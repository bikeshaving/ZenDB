/**
 * Schema management shared by every driver: creating tables and views, and
 * finding and adding what an existing table lacks. A driver supplies only a
 * way to run SQL.
 */

import type {EnsureResult} from "./database.js";
import {generateColumnDDL, generateDDL, generateViewDDL} from "./ddl.js";
import {
	ConstraintPreflightError,
	EnsureError,
	SchemaDriftError,
	type EnsureOperation,
} from "./errors.js";
import {quoteIdent, renderDDL, type SQLDialect} from "./sql.js";
import {getTableMeta, type Table, type View} from "./table.js";

type Row = Record<string, any>;

export interface SchemaConnection {
	readonly dialect: SQLDialect;
	/** Run a statement that returns no rows. */
	exec(sql: string): Promise<unknown>;
	/** Run a query, with the dialect's placeholders. */
	query(sql: string, params?: unknown[]): Promise<Row[]>;
}

export interface ColumnInfo {
	name: string;
	type: string;
	notnull: boolean;
}

interface IndexInfo {
	name: string;
	columns: string[];
	/** Whether it makes its columns unique across the whole table. */
	unique: boolean;
}

interface ForeignKeyInfo {
	columns: string[];
	refTable: string;
	refColumns: string[];
}

interface ForeignKey extends ForeignKeyInfo {
	onDelete?: string;
	/** Names the key in errors: `a->t.b`, or `(a,b)->t.(c,d)` if compound. */
	label: string;
}

// ============================================================================
// Introspection
// ============================================================================

/** Group rows that each describe one column of something, keeping their order. */
function groupRows(rows: Row[], key: string): Row[][] {
	const groups = new Map<unknown, Row[]>();
	for (const row of rows) {
		const group = groups.get(row[key]);
		if (group) group.push(row);
		else groups.set(row[key], [row]);
	}
	return [...groups.values()];
}

async function tableExists(
	conn: SchemaConnection,
	tableName: string,
): Promise<boolean> {
	const sql = {
		sqlite: `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`,
		postgresql: `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
		mysql: `SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?`,
	}[conn.dialect];
	return (await conn.query(sql, [tableName])).length > 0;
}

export async function getColumns(
	conn: SchemaConnection,
	tableName: string,
): Promise<ColumnInfo[]> {
	if (conn.dialect === "sqlite") {
		const rows = await conn.query(
			`PRAGMA table_info(${quoteIdent(tableName, "sqlite")})`,
		);
		return rows.map((row) => ({
			name: row.name,
			type: row.type,
			notnull: row.notnull === 1,
		}));
	}

	const [schema, param] =
		conn.dialect === "mysql" ? ["DATABASE()", "?"] : ["'public'", "$1"];
	const rows = await conn.query(
		`SELECT column_name AS name, data_type AS type, is_nullable AS nullable
		FROM information_schema.columns
		WHERE table_schema = ${schema} AND table_name = ${param}
		ORDER BY ordinal_position`,
		[tableName],
	);
	return rows.map((row) => ({
		name: row.name,
		type: row.type,
		notnull: row.nullable === "NO",
	}));
}

/** The table's indexes, except its primary key's. */
async function getIndexes(
	conn: SchemaConnection,
	tableName: string,
): Promise<IndexInfo[]> {
	if (conn.dialect === "sqlite") {
		const indexes: IndexInfo[] = [];
		for (const index of await conn.query(
			`PRAGMA index_list(${quoteIdent(tableName, "sqlite")})`,
		)) {
			if (index.origin === "pk") continue;
			const columns = await conn.query(
				`PRAGMA index_info(${quoteIdent(index.name, "sqlite")})`,
			);
			indexes.push({
				name: index.name,
				columns: columns.map((column) => column.name),
				unique: index.unique === 1 && index.partial === 0,
			});
		}
		return indexes;
	}

	// One row per column. An expression's column is null, which matches no field.
	const rows = await conn.query(
		conn.dialect === "mysql"
			? `SELECT index_name AS name, column_name AS col, non_unique = 0 AS is_unique
				FROM information_schema.statistics
				WHERE table_schema = DATABASE() AND table_name = ? AND index_name != 'PRIMARY'
				ORDER BY index_name, seq_in_index`
			: `SELECT i.relname AS name, a.attname AS col,
					ix.indisunique AND ix.indpred IS NULL AS is_unique
				FROM pg_index ix
				JOIN pg_class i ON i.oid = ix.indexrelid
				JOIN pg_class t ON t.oid = ix.indrelid
				JOIN pg_namespace n ON n.oid = t.relnamespace
				CROSS JOIN LATERAL unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
				LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
				WHERE n.nspname = 'public' AND t.relname = $1
					AND NOT ix.indisprimary AND k.ord <= ix.indnkeyatts
				ORDER BY i.relname, k.ord`,
		[tableName],
	);
	return groupRows(rows, "name").map((columns) => ({
		name: columns[0].name,
		columns: columns.map((row) => row.col),
		// MySQL has no booleans, and drivers differ on the number type
		unique: Boolean(Number(columns[0].is_unique)),
	}));
}

async function getForeignKeys(
	conn: SchemaConnection,
	tableName: string,
): Promise<ForeignKeyInfo[]> {
	// One row per column
	const sql = {
		sqlite: `SELECT id AS name, "from" AS col, "table" AS ref_table, "to" AS ref_col
			FROM pragma_foreign_key_list(?) ORDER BY id, seq`,
		postgresql: `SELECT c.conname AS name, a.attname AS col,
				rt.relname AS ref_table, ra.attname AS ref_col
			FROM pg_constraint c
			JOIN pg_class t ON t.oid = c.conrelid
			JOIN pg_namespace n ON n.oid = t.relnamespace
			JOIN pg_class rt ON rt.oid = c.confrelid
			CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(attnum, ref_attnum, ord)
			JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
			JOIN pg_attribute ra ON ra.attrelid = rt.oid AND ra.attnum = k.ref_attnum
			WHERE c.contype = 'f' AND n.nspname = 'public' AND t.relname = $1
			ORDER BY c.conname, k.ord`,
		mysql: `SELECT constraint_name AS name, column_name AS col,
				referenced_table_name AS ref_table, referenced_column_name AS ref_col
			FROM information_schema.key_column_usage
			WHERE table_schema = DATABASE() AND table_name = ?
				AND referenced_table_name IS NOT NULL
			ORDER BY constraint_name, ordinal_position`,
	}[conn.dialect];
	const rows = await conn.query(sql, [tableName]);
	return groupRows(rows, "name").map((columns) => ({
		columns: columns.map((row) => row.col),
		refTable: columns[0].ref_table,
		refColumns: columns.map((row) => row.ref_col),
	}));
}

// ============================================================================
// Comparing the table with its definition
// ============================================================================

function sameColumns(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((column, i) => column === b[i]);
}

async function missingUniqueFields(
	conn: SchemaConnection,
	table: Table<any>,
): Promise<string[]> {
	const {fields} = getTableMeta(table);
	const unique = Object.keys(fields).filter((name) => fields[name].unique);
	if (unique.length === 0) return [];

	// A unique constraint always has an index behind it
	const indexes = await getIndexes(conn, table.name);
	return unique.filter(
		(name) =>
			!indexes.some(
				(index) => index.unique && sameColumns(index.columns, [name]),
			),
	);
}

async function missingForeignKeys(
	conn: SchemaConnection,
	table: Table<any>,
): Promise<ForeignKey[]> {
	const defined: ForeignKey[] = [
		...getTableMeta(table).references.map((ref) => ({
			columns: [ref.fieldName],
			refTable: ref.table.name,
			refColumns: [ref.referencedField],
			onDelete: ref.onDelete,
			label: `${ref.fieldName}->${ref.table.name}.${ref.referencedField}`,
		})),
		...table.compoundReferences.map((ref) => {
			const refColumns = ref.referencedFields ?? ref.fields;
			return {
				columns: ref.fields,
				refTable: ref.table.name,
				refColumns,
				onDelete: ref.onDelete,
				label: `(${ref.fields.join(",")})->${ref.table.name}.(${refColumns.join(",")})`,
			};
		}),
	];
	if (defined.length === 0) return [];

	const existing = await getForeignKeys(conn, table.name);
	return defined.filter(
		(fk) =>
			!existing.some(
				(other) =>
					other.refTable === fk.refTable &&
					sameColumns(other.columns, fk.columns) &&
					sameColumns(other.refColumns, fk.refColumns),
			),
	);
}

async function checkMissingConstraints(
	conn: SchemaConnection,
	table: Table<any>,
): Promise<void> {
	const suggestion = `Run db.ensureConstraints(${table.name}) to apply constraints`;

	for (const name of await missingUniqueFields(conn, table)) {
		throw new SchemaDriftError(
			`Table "${table.name}" is missing UNIQUE constraint on column "${name}"`,
			{table: table.name, drift: `missing unique:${name}`, suggestion},
		);
	}

	for (const fk of await missingForeignKeys(conn, table)) {
		throw new SchemaDriftError(
			`Table "${table.name}" is missing FOREIGN KEY ${fk.label}`,
			{table: table.name, drift: `missing fk:${fk.label}`, suggestion},
		);
	}
}

// ============================================================================
// Changing the table
// ============================================================================

async function execDDL(
	conn: SchemaConnection,
	[strings, ...values]: ReturnType<typeof generateDDL>,
): Promise<void> {
	const sql = renderDDL(strings, values, conn.dialect);
	for (const statement of sql.split(";")) {
		if (statement.trim()) await conn.exec(statement.trim());
	}
}

async function addMissingColumns(
	conn: SchemaConnection,
	table: Table<any>,
): Promise<boolean> {
	const existing = new Set(
		(await getColumns(conn, table.name)).map((column) => column.name),
	);
	const {fields} = getTableMeta(table);
	// Only PostgreSQL has ADD COLUMN IF NOT EXISTS
	const add = `ALTER TABLE ${quoteIdent(table.name, conn.dialect)} ADD COLUMN ${
		conn.dialect === "postgresql" ? "IF NOT EXISTS " : ""
	}`;

	let applied = false;
	for (const [name, zodType] of Object.entries<any>(table.schema.shape)) {
		if (existing.has(name)) continue;
		const [strings, ...values] = generateColumnDDL(
			name,
			zodType,
			fields[name] || {},
			conn.dialect,
		);
		await conn.exec(add + renderDDL(strings, values, conn.dialect));
		applied = true;
	}
	return applied;
}

async function createIndex(
	conn: SchemaConnection,
	name: string,
	tableName: string,
	columns: readonly string[],
	unique = false,
): Promise<void> {
	const q = (id: string) => quoteIdent(id, conn.dialect);
	// MySQL has no CREATE INDEX IF NOT EXISTS
	await conn.exec(
		`CREATE ${unique ? "UNIQUE " : ""}INDEX ${
			conn.dialect === "mysql" ? "" : "IF NOT EXISTS "
		}${q(name)} ON ${q(tableName)} (${columns.map(q).join(", ")})`,
	);
}

async function addMissingIndexes(
	conn: SchemaConnection,
	table: Table<any>,
): Promise<boolean> {
	const existing = new Set(
		(await getIndexes(conn, table.name)).map((index) => index.name),
	);
	const defined = [
		...getTableMeta(table).indexed.map((name) => [name]),
		...table.indexes,
	];

	let applied = false;
	for (const columns of defined) {
		const name = `idx_${table.name}_${columns.join("_")}`;
		if (existing.has(name)) continue;
		await createIndex(conn, name, table.name, columns);
		applied = true;
	}
	return applied;
}

/** Create the table's active view, if it has soft delete. */
async function ensureActiveView(
	conn: SchemaConnection,
	table: Table<any>,
): Promise<boolean> {
	const meta = getTableMeta(table);
	if (meta.softDeleteField && !meta.activeView) {
		// Accessing .active creates and registers the view
		void (table as any).active;
	}
	if (!meta.activeView) return false;
	await ensureView(conn, meta.activeView);
	return true;
}

/** Throw if any rows would break a constraint about to be added. */
async function preflight(
	conn: SchemaConnection,
	tableName: string,
	constraint: string,
	problem: string,
	violations: string,
): Promise<void> {
	const [row] = await conn.query(
		`SELECT COUNT(*) AS violations FROM (${violations}) AS v`,
	);
	const violationCount = Number(row.violations);
	if (violationCount > 0) {
		throw new ConstraintPreflightError(
			`Cannot add ${constraint} to table "${tableName}": ${problem}`,
			{table: tableName, constraint, violationCount, query: violations},
		);
	}
}

async function addUnique(
	conn: SchemaConnection,
	tableName: string,
	column: string,
): Promise<void> {
	const col = quoteIdent(column, conn.dialect);
	await preflight(
		conn,
		tableName,
		`unique:${column}`,
		"duplicate values exist",
		// UNIQUE allows any number of NULLs
		`SELECT ${col}, COUNT(*) FROM ${quoteIdent(tableName, conn.dialect)} WHERE ${col} IS NOT NULL GROUP BY ${col} HAVING COUNT(*) > 1`,
	);
	await createIndex(
		conn,
		`uniq_${tableName}_${column}`,
		tableName,
		[column],
		true,
	);
}

async function addForeignKey(
	conn: SchemaConnection,
	tableName: string,
	fk: ForeignKey,
): Promise<void> {
	if (conn.dialect === "sqlite") {
		throw new Error(
			`Adding foreign key constraints to existing SQLite tables requires table rebuild. ` +
				`Table "${tableName}" is missing ${fk.label}. ` +
				`Please use a manual migration.`,
		);
	}

	const q = (id: string) => quoteIdent(id, conn.dialect);
	const notNull = fk.columns.map((column) => `t.${q(column)} IS NOT NULL`);
	const matches = fk.columns.map(
		(column, i) => `r.${q(fk.refColumns[i])} = t.${q(column)}`,
	);
	await preflight(
		conn,
		tableName,
		`fk:${fk.label}`,
		"orphan records exist",
		`SELECT t.* FROM ${q(tableName)} t WHERE ${notNull.join(" AND ")} AND NOT EXISTS (SELECT 1 FROM ${q(fk.refTable)} r WHERE ${matches.join(" AND ")})`,
	);

	await conn.exec(
		`ALTER TABLE ${q(tableName)} ADD CONSTRAINT ${q(`fk_${tableName}_${fk.columns.join("_")}`)} ` +
			`FOREIGN KEY (${fk.columns.map(q).join(", ")}) ` +
			`REFERENCES ${q(fk.refTable)} (${fk.refColumns.map(q).join(", ")})` +
			(fk.onDelete ? ` ON DELETE ${fk.onDelete.toUpperCase()}` : ""),
	);
}

// ============================================================================
// Driver methods
// ============================================================================

function assertNotView(table: Table<any>): void {
	const meta = getTableMeta(table);
	if (meta.isView) {
		throw new Error(
			`Cannot ensure view "${table.name}". Use the base table "${meta.viewOf}" instead.`,
		);
	}
}

/** Wrap an unexpected failure with the operation and step it happened in. */
function throwEnsureError(
	error: unknown,
	operation: EnsureOperation,
	table: string,
	step: number,
): never {
	if (
		error instanceof SchemaDriftError ||
		error instanceof ConstraintPreflightError ||
		error instanceof EnsureError
	) {
		throw error;
	}
	throw new EnsureError(
		`${operation} failed at step ${step}: ${error instanceof Error ? error.message : String(error)}`,
		{operation, table, step},
		{cause: error},
	);
}

/**
 * Create the table, or add an existing table's missing columns and non-unique
 * indexes. Throws SchemaDriftError if an existing table lacks constraints.
 */
export async function ensureTable(
	conn: SchemaConnection,
	table: Table<any>,
): Promise<EnsureResult> {
	assertNotView(table);
	let step = 0;
	let applied = false;
	try {
		if (!(await tableExists(conn, table.name))) {
			step = 1;
			await execDDL(conn, generateDDL(table, {dialect: conn.dialect}));
			applied = true;
		} else {
			step = 2;
			applied = await addMissingColumns(conn, table);
			step = 3;
			applied = (await addMissingIndexes(conn, table)) || applied;
			step = 4;
			await checkMissingConstraints(conn, table);
		}
		step = 5;
		applied = (await ensureActiveView(conn, table)) || applied;
		return {applied};
	} catch (error) {
		throwEnsureError(error, "ensureTable", table.name, step);
	}
}

/** Create the view, replacing it if it exists. */
export async function ensureView(
	conn: SchemaConnection,
	view: View<any>,
): Promise<EnsureResult> {
	await execDDL(conn, generateViewDDL(view, {dialect: conn.dialect}));
	return {applied: true};
}

/**
 * Add an existing table's missing unique and foreign key constraints. Throws
 * ConstraintPreflightError if its rows would break one.
 */
export async function ensureConstraints(
	conn: SchemaConnection,
	table: Table<any>,
): Promise<EnsureResult> {
	assertNotView(table);
	let step = 0;
	let applied = false;
	try {
		if (!(await tableExists(conn, table.name))) {
			throw new Error(
				`Table "${table.name}" does not exist. Run ensureTable() first.`,
			);
		}
		step = 1;
		const uniqueFields = await missingUniqueFields(conn, table);
		const foreignKeys = await missingForeignKeys(conn, table);
		step = 2;
		for (const name of uniqueFields) {
			await addUnique(conn, table.name, name);
			applied = true;
		}
		step = 3;
		for (const fk of foreignKeys) {
			await addForeignKey(conn, table.name, fk);
			applied = true;
		}
		return {applied};
	} catch (error) {
		throwEnsureError(error, "ensureConstraints", table.name, step);
	}
}

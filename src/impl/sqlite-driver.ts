/**
 * The SQLite driver, over any synchronous SQLite connection shaped like
 * better-sqlite3's: better-sqlite3 itself (@b9g/zen/sqlite) or Node's
 * built-in node:sqlite (@b9g/zen/node).
 */

import type {Driver, EnsureResult} from "../zen.js";
import {
	ConstraintViolationError,
	isSQLBuiltin,
	isSQLIdentifier,
} from "../zen.js";
import type {Table, View} from "./table.js";
import {getTableMeta} from "./table.js";
import {
	EnsureError,
	SchemaDriftError,
	ConstraintPreflightError,
} from "./errors.js";
import {generateDDL, generateColumnDDL, generateViewDDL} from "./ddl.js";
import {
	renderDDL,
	quoteIdent as quoteIdentDialect,
	resolveSQLBuiltin,
} from "./sql.js";

/** A prepared statement, as better-sqlite3 and node:sqlite both have it. */
export interface SQLiteStatement {
	all(...params: any[]): unknown[];
	get(...params: any[]): unknown;
	run(...params: any[]): {changes: number | bigint};
}

/** A synchronous SQLite connection, as better-sqlite3 and node:sqlite both have it. */
export interface SQLiteConnection {
	prepare(sql: string): SQLiteStatement;
	exec(sql: string): unknown;
	close(): unknown;
}

/** The path in a `file:` URL, or the string itself. */
export function sqlitePath(url: string): string {
	return url.startsWith("file:") ? url.slice(5) : url;
}

// node:sqlite reports every SQLite error as ERR_SQLITE_ERROR with the
// numeric result code in errcode, where better-sqlite3 names it in code.
const SQLITE_CONSTRAINT = 19;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

const SQLITE_BUSY = 5;

/**
 * How long a statement waits for another connection's lock, in milliseconds.
 * SQLite's own default is 0, which fails at once with "database is locked".
 */
const SQLITE_BUSY_TIMEOUT = 5000;

const DIALECT = "sqlite" as const;

function isBusyError(error: unknown): boolean {
	const {code, errcode} = (error ?? {}) as {code?: unknown; errcode?: unknown};
	return (
		// Extended result codes keep the primary code in the low byte.
		(typeof errcode === "number" && (errcode & 0xff) === SQLITE_BUSY) ||
		(typeof code === "string" && code.startsWith("SQLITE_BUSY"))
	);
}

const WAL_TRIES = 5;
const WAL_RETRY_DELAY = 10;

/**
 * Switch to WAL mode for better concurrency, unless the file stays busy.
 * SQLite can refuse this switch at once, whatever busy_timeout is, when
 * another connection is writing, as when several workers open a new file. So
 * it gets a few quick tries, which block the thread for about 50ms at most.
 * The mode is stored in the file, so whichever connection succeeds sets it for
 * all of them, and everything works without it, so a busy file is no error.
 */
function enableWAL(db: SQLiteConnection): void {
	// Each try fails at once rather than waiting; better-sqlite3 defaults to 5s
	db.exec("PRAGMA busy_timeout = 0");
	for (let tries = 1; ; tries++) {
		try {
			db.exec("PRAGMA journal_mode = WAL");
			return;
		} catch (error) {
			if (!isBusyError(error)) throw error;
			if (tries === WAL_TRIES) return;
			// The constructor is synchronous, so sleep without yielding
			Atomics.wait(
				new Int32Array(new SharedArrayBuffer(4)),
				0,
				0,
				WAL_RETRY_DELAY,
			);
		}
	}
}

/**
 * Quote an identifier using SQLite double quotes.
 */
function quoteIdent(name: string): string {
	return quoteIdentDialect(name, DIALECT);
}

/**
 * Build SQL from template parts using ? placeholders.
 * SQL symbols and identifiers are inlined directly; other values use placeholders.
 */
function buildSQL(
	strings: TemplateStringsArray,
	values: unknown[],
): {sql: string; params: unknown[]} {
	let sql = strings[0];
	const params: unknown[] = [];

	for (let i = 0; i < values.length; i++) {
		let value = values[i];
		if (isSQLBuiltin(value)) {
			sql += resolveSQLBuiltin(value) + strings[i + 1];
		} else if (isSQLIdentifier(value)) {
			sql += quoteIdent(value.name) + strings[i + 1];
		} else {
			sql += "?" + strings[i + 1];
			// Convert booleans to integers - better-sqlite3 doesn't accept true/false
			if (typeof value === "boolean") {
				value = value ? 1 : 0;
			}
			params.push(value);
		}
	}

	return {sql, params};
}

/**
 * The shared SQLite driver. Use @b9g/zen/sqlite or @b9g/zen/node, which
 * open the connection for it.
 */
export class SQLiteDriverBase implements Driver {
	readonly supportsReturning = true;
	#db: SQLiteConnection;

	constructor(db: SQLiteConnection) {
		this.#db = db;

		enableWAL(this.#db);

		// Every later statement waits for a lock instead of failing at once
		this.#db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT}`);

		// Enable foreign key constraints
		this.#db.exec("PRAGMA foreign_keys = ON");
	}

	/**
	 * Convert SQLite errors to Zealot errors.
	 */
	#handleError(error: unknown): never {
		if (error && typeof error === "object" && "code" in error) {
			const errcode = (error as any).errcode;
			const code =
				errcode === SQLITE_CONSTRAINT_UNIQUE
					? "SQLITE_CONSTRAINT_UNIQUE"
					: errcode === SQLITE_CONSTRAINT
						? "SQLITE_CONSTRAINT"
						: (error as any).code;
			const message = (error as any).message || String(error);

			// SQLite constraint violations
			if (code === "SQLITE_CONSTRAINT" || code === "SQLITE_CONSTRAINT_UNIQUE") {
				// Extract table.column from message
				// Example: "UNIQUE constraint failed: users.email"
				const match = message.match(/constraint failed: (\w+)\.(\w+)/i);
				const table = match ? match[1] : undefined;
				const column = match ? match[2] : undefined;
				const constraint = match ? `${table}.${column}` : undefined;

				// Determine kind from error code
				let kind: "unique" | "foreign_key" | "check" | "not_null" | "unknown" =
					"unknown";
				if (code === "SQLITE_CONSTRAINT_UNIQUE") kind = "unique";
				else if (message.includes("UNIQUE")) kind = "unique";
				else if (message.includes("FOREIGN KEY")) kind = "foreign_key";
				else if (message.includes("NOT NULL")) kind = "not_null";
				else if (message.includes("CHECK")) kind = "check";

				throw new ConstraintViolationError(
					message,
					{
						kind,
						constraint,
						table,
						column,
					},
					{
						cause: error,
					},
				);
			}
		}
		throw error;
	}

	async all<T>(strings: TemplateStringsArray, values: unknown[]): Promise<T[]> {
		try {
			const {sql, params} = buildSQL(strings, values);
			return this.#db.prepare(sql).all(...params) as T[];
		} catch (error) {
			return this.#handleError(error);
		}
	}

	async get<T>(
		strings: TemplateStringsArray,
		values: unknown[],
	): Promise<T | null> {
		try {
			const {sql, params} = buildSQL(strings, values);
			return (this.#db.prepare(sql).get(...params) as T) ?? null;
		} catch (error) {
			return this.#handleError(error);
		}
	}

	async run(strings: TemplateStringsArray, values: unknown[]): Promise<number> {
		try {
			const {sql, params} = buildSQL(strings, values);
			const result = this.#db.prepare(sql).run(...params);
			return Number(result.changes);
		} catch (error) {
			return this.#handleError(error);
		}
	}

	async val<T>(
		strings: TemplateStringsArray,
		values: unknown[],
	): Promise<T | null> {
		try {
			const {sql, params} = buildSQL(strings, values);
			const row = this.#db.prepare(sql).get(...params);
			return (
				row === undefined || row === null
					? row
					: Object.values(row as Record<string, unknown>)[0]
			) as T;
		} catch (error) {
			return this.#handleError(error);
		}
	}

	async close(): Promise<void> {
		this.#db.close();
	}

	// ==========================================================================
	// Type Encoding/Decoding
	// ==========================================================================

	/**
	 * Encode a JS value for database insertion.
	 * SQLite: needs conversion for Date and boolean.
	 */
	encodeValue(value: unknown, fieldType: string): unknown {
		if (value === null || value === undefined) {
			return value;
		}

		switch (fieldType) {
			case "datetime":
				if (value instanceof Date && !isNaN(value.getTime())) {
					// SQLite: ISO 8601 works
					return value.toISOString();
				}
				return value;

			case "boolean":
				// SQLite: use 0/1
				return value ? 1 : 0;

			case "json":
				// Stringify for TEXT storage
				return JSON.stringify(value);

			default:
				return value;
		}
	}

	/**
	 * Decode a database value to JS.
	 * SQLite: handles 0/1 booleans and datetime strings.
	 */
	decodeValue(value: unknown, fieldType: string): unknown {
		if (value === null || value === undefined) {
			return value;
		}

		switch (fieldType) {
			case "datetime":
				if (value instanceof Date) {
					if (isNaN(value.getTime())) {
						throw new Error(`Invalid Date object received from database`);
					}
					return value;
				}
				if (typeof value === "string") {
					const date = new Date(value);
					if (isNaN(date.getTime())) {
						throw new Error(
							`Invalid date value: "${value}" cannot be parsed as a valid date`,
						);
					}
					return date;
				}
				return value;

			case "boolean":
				// SQLite: 0/1
				if (typeof value === "number") {
					return value !== 0;
				}
				return value;

			case "json":
				if (typeof value === "string") {
					return JSON.parse(value);
				}
				return value;

			default:
				return value;
		}
	}

	async transaction<T>(fn: (txDriver: Driver) => Promise<T>): Promise<T> {
		// better-sqlite3 uses a single connection, so we pass `this` as the transaction driver.
		// Since `this` already has encodeValue/decodeValue, no additional setup needed.
		// All operations will use the same connection within the transaction.
		this.#db.exec("BEGIN");
		try {
			const result = await fn(this);
			this.#db.exec("COMMIT");
			return result;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	async withMigrationLock<T>(fn: () => Promise<T>): Promise<T> {
		// SQLite: BEGIN EXCLUSIVE acquires database-level write lock
		// This prevents all other connections from reading or writing
		this.#db.exec("BEGIN EXCLUSIVE");
		try {
			const result = await fn();
			this.#db.exec("COMMIT");
			return result;
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}

	// ==========================================================================
	// Schema Management
	// ==========================================================================

	async ensureTable<T extends Table<any>>(table: T): Promise<EnsureResult> {
		const meta = getTableMeta(table);
		if (meta.isView) {
			throw new Error(
				`Cannot ensure view "${table.name}". Use the base table "${meta.viewOf}" instead.`,
			);
		}
		const tableName = table.name;
		let step = 0;
		let applied = false;

		try {
			// Step 0: Check if table exists
			const exists = await this.#tableExists(tableName);

			if (!exists) {
				// Step 1: Create table with full structure
				step = 1;
				const ddlTemplate = generateDDL(table, {dialect: DIALECT});
				const ddlSQL = renderDDL(ddlTemplate[0], ddlTemplate.slice(1), DIALECT);

				// Execute each statement (CREATE TABLE + CREATE INDEX statements)
				for (const stmt of ddlSQL.split(";").filter((s) => s.trim())) {
					this.#db.exec(stmt.trim());
				}
				applied = true;
			} else {
				// Step 2: Add missing columns
				step = 2;
				const columnsApplied = await this.#ensureMissingColumns(table);
				applied = applied || columnsApplied;

				// Step 3: Add missing non-unique indexes
				step = 3;
				const indexesApplied = await this.#ensureMissingIndexes(table);
				applied = applied || indexesApplied;

				// Step 4: Check for missing constraints (throws SchemaDriftError)
				step = 4;
				await this.#checkMissingConstraints(table);
			}

			// Step 5: Ensure views exist
			step = 5;
			const viewsApplied = await this.#ensureViews(table);
			applied = applied || viewsApplied;

			return {applied};
		} catch (error) {
			if (error instanceof SchemaDriftError || error instanceof EnsureError) {
				throw error;
			}
			throw new EnsureError(
				`ensureTable failed at step ${step}: ${error instanceof Error ? error.message : String(error)}`,
				{operation: "ensureTable", table: tableName, step},
				{cause: error},
			);
		}
	}

	async ensureView<T extends View<any>>(viewObj: T): Promise<EnsureResult> {
		// Generate and execute the view DDL
		const ddlTemplate = generateViewDDL(viewObj, {dialect: DIALECT});
		const ddlSQL = renderDDL(ddlTemplate[0], ddlTemplate.slice(1), DIALECT);

		// Execute each statement (DROP VIEW + CREATE VIEW)
		for (const stmt of ddlSQL.split(";").filter((s) => s.trim())) {
			this.#db.exec(stmt.trim());
		}

		return {applied: true};
	}

	/**
	 * Ensure the active view exists for this table (if it has soft delete).
	 * Creates the view using generateViewDDL.
	 */
	async #ensureViews<T extends Table<any>>(table: T): Promise<boolean> {
		const meta = getTableMeta(table);

		// If table has soft delete, ensure the active view is registered
		// by accessing .active (which lazily creates it)
		if (meta.softDeleteField && !meta.activeView) {
			void (table as any).active;
		}

		const activeView = meta.activeView;

		// Skip if no active view registered
		if (!activeView) {
			return false;
		}

		// Generate and execute the view DDL
		const ddlTemplate = generateViewDDL(activeView, {dialect: DIALECT});
		const ddlSQL = renderDDL(ddlTemplate[0], ddlTemplate.slice(1), DIALECT);

		// Execute each statement (DROP VIEW + CREATE VIEW)
		for (const stmt of ddlSQL.split(";").filter((s) => s.trim())) {
			this.#db.exec(stmt.trim());
		}

		return true;
	}

	async ensureConstraints<T extends Table<any>>(
		table: T,
	): Promise<EnsureResult> {
		const meta = getTableMeta(table);
		if (meta.isView) {
			throw new Error(
				`Cannot ensure view "${table.name}". Use the base table "${meta.viewOf}" instead.`,
			);
		}
		const tableName = table.name;
		let step = 0;
		let applied = false;

		try {
			// Step 0: Verify table exists
			const exists = await this.#tableExists(tableName);
			if (!exists) {
				throw new Error(
					`Table "${tableName}" does not exist. Run ensureTable() first.`,
				);
			}

			// Step 1: Get current constraints
			step = 1;
			const existingConstraints = await this.#getConstraints(tableName);

			// Step 2: Apply missing unique constraints with preflight
			step = 2;
			const uniquesApplied = await this.#ensureUniqueConstraints(
				table,
				existingConstraints,
			);
			applied = applied || uniquesApplied;

			// Step 3: Apply missing foreign keys with preflight
			step = 3;
			const fksApplied = await this.#ensureForeignKeys(
				table,
				existingConstraints,
			);
			applied = applied || fksApplied;

			return {applied};
		} catch (error) {
			if (
				error instanceof ConstraintPreflightError ||
				error instanceof EnsureError
			) {
				throw error;
			}
			throw new EnsureError(
				`ensureConstraints failed at step ${step}: ${error instanceof Error ? error.message : String(error)}`,
				{operation: "ensureConstraints", table: tableName, step},
				{cause: error},
			);
		}
	}

	// ==========================================================================
	// Introspection Helpers (private)
	// ==========================================================================

	async #tableExists(tableName: string): Promise<boolean> {
		const result = this.#db
			.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`)
			.all(tableName);
		return result.length > 0;
	}

	async getColumns(
		tableName: string,
	): Promise<{name: string; type: string; notnull: boolean}[]> {
		const result = this.#db
			.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`)
			.all();
		return (result as any[]).map((row) => ({
			name: row.name,
			type: row.type,
			notnull: row.notnull === 1,
		}));
	}

	async explain(
		strings: TemplateStringsArray,
		values: unknown[],
	): Promise<Record<string, unknown>[]> {
		const {sql, params} = buildSQL(strings, values);
		return this.#db
			.prepare(`EXPLAIN QUERY PLAN ${sql}`)
			.all(...params) as Record<string, unknown>[];
	}

	async #getIndexes(
		tableName: string,
	): Promise<{name: string; columns: string[]; unique: boolean}[]> {
		const indexList = this.#db
			.prepare(`PRAGMA index_list(${quoteIdent(tableName)})`)
			.all() as any[];

		const indexes: {name: string; columns: string[]; unique: boolean}[] = [];
		for (const idx of indexList) {
			if (idx.origin === "pk") continue; // Skip primary key index
			const indexInfo = this.#db
				.prepare(`PRAGMA index_info(${quoteIdent(idx.name)})`)
				.all() as any[];
			indexes.push({
				name: idx.name,
				columns: indexInfo.map((col) => col.name),
				unique: idx.unique === 1,
			});
		}
		return indexes;
	}

	async #getConstraints(tableName: string): Promise<
		{
			name: string;
			type: "unique" | "foreign_key" | "primary_key";
			columns: string[];
			referencedTable?: string;
			referencedColumns?: string[];
		}[]
	> {
		const constraints: any[] = [];

		// Get unique constraints from indexes
		const indexes = await this.#getIndexes(tableName);
		for (const idx of indexes) {
			if (idx.unique) {
				constraints.push({
					name: idx.name,
					type: "unique",
					columns: idx.columns,
				});
			}
		}

		// Get foreign keys
		const fks = this.#db
			.prepare(`PRAGMA foreign_key_list(${quoteIdent(tableName)})`)
			.all() as any[];

		// Group by id (each FK can span multiple columns)
		const fkMap = new Map<
			number,
			{table: string; from: string[]; to: string[]}
		>();
		for (const fk of fks) {
			if (!fkMap.has(fk.id)) {
				fkMap.set(fk.id, {table: fk.table, from: [], to: []});
			}
			const entry = fkMap.get(fk.id)!;
			entry.from.push(fk.from);
			entry.to.push(fk.to);
		}

		for (const [id, fk] of fkMap) {
			constraints.push({
				name: `fk_${tableName}_${id}`,
				type: "foreign_key",
				columns: fk.from,
				referencedTable: fk.table,
				referencedColumns: fk.to,
			});
		}

		return constraints;
	}

	// ==========================================================================
	// Schema Ensure Helpers (private)
	// ==========================================================================

	async #ensureMissingColumns<T extends Table<any>>(
		table: T,
	): Promise<boolean> {
		const existingCols = await this.getColumns(table.name);
		const existingColNames = new Set(existingCols.map((c) => c.name));
		const schemaFields = Object.keys(table.schema.shape);

		let applied = false;
		for (const fieldName of schemaFields) {
			if (!existingColNames.has(fieldName)) {
				await this.#addColumn(table, fieldName);
				applied = true;
			}
		}
		return applied;
	}

	async #addColumn<T extends Table<any>>(
		table: T,
		fieldName: string,
	): Promise<void> {
		const zodType = table.schema.shape[fieldName];
		const fieldMeta = getTableMeta(table).fields[fieldName] || {};

		const colTemplate = generateColumnDDL(
			fieldName,
			zodType,
			fieldMeta,
			DIALECT,
		);
		const colSQL = renderDDL(colTemplate[0], colTemplate.slice(1), DIALECT);

		// SQLite doesn't support IF NOT EXISTS in ALTER TABLE ADD COLUMN
		const sql = `ALTER TABLE ${quoteIdent(table.name)} ADD COLUMN ${colSQL}`;
		this.#db.exec(sql);
	}

	async #ensureMissingIndexes<T extends Table<any>>(
		table: T,
	): Promise<boolean> {
		const existingIndexes = await this.#getIndexes(table.name);
		const existingIndexNames = new Set(existingIndexes.map((i) => i.name));
		const meta = getTableMeta(table);

		let applied = false;

		// Per-field indexes
		for (const fieldName of meta.indexed) {
			const indexName = `idx_${table.name}_${fieldName}`;
			if (!existingIndexNames.has(indexName)) {
				await this.#createIndex(table.name, [fieldName], false);
				applied = true;
			}
		}

		// Compound indexes
		for (const indexCols of table.indexes) {
			const indexName = `idx_${table.name}_${indexCols.join("_")}`;
			if (!existingIndexNames.has(indexName)) {
				await this.#createIndex(table.name, indexCols, false);
				applied = true;
			}
		}

		return applied;
	}

	async #createIndex(
		tableName: string,
		columns: string[],
		unique: boolean,
	): Promise<string> {
		// Use different prefixes for unique vs non-unique to avoid conflicts
		// when upgrading from non-unique to unique index
		const prefix = unique ? "uniq" : "idx";
		const indexName = `${prefix}_${tableName}_${columns.join("_")}`;
		const uniqueClause = unique ? "UNIQUE " : "";
		const columnList = columns.map(quoteIdent).join(", ");
		const sql = `CREATE ${uniqueClause}INDEX IF NOT EXISTS ${quoteIdent(indexName)} ON ${quoteIdent(tableName)} (${columnList})`;
		this.#db.exec(sql);
		return indexName;
	}

	async #checkMissingConstraints<T extends Table<any>>(
		table: T,
	): Promise<void> {
		const existingConstraints = await this.#getConstraints(table.name);
		const meta = getTableMeta(table);

		// Check for missing unique constraints
		for (const fieldName of Object.keys(meta.fields)) {
			const fieldMeta = meta.fields[fieldName];
			if (fieldMeta.unique) {
				const hasUnique = existingConstraints.some(
					(c) =>
						c.type === "unique" &&
						c.columns.length === 1 &&
						c.columns[0] === fieldName,
				);
				if (!hasUnique) {
					throw new SchemaDriftError(
						`Table "${table.name}" is missing UNIQUE constraint on column "${fieldName}"`,
						{
							table: table.name,
							drift: `missing unique:${fieldName}`,
							suggestion: `Run ensureConstraints() to apply constraints`,
						},
					);
				}
			}
		}

		// Check for missing foreign keys
		for (const ref of meta.references) {
			const hasFk = existingConstraints.some(
				(c) =>
					c.type === "foreign_key" &&
					c.columns.length === 1 &&
					c.columns[0] === ref.fieldName &&
					c.referencedTable === ref.table.name &&
					c.referencedColumns?.[0] === ref.referencedField,
			);
			if (!hasFk) {
				throw new SchemaDriftError(
					`Table "${table.name}" is missing FOREIGN KEY on column "${ref.fieldName}" -> "${ref.table.name}"."${ref.referencedField}"`,
					{
						table: table.name,
						drift: `missing fk:${ref.fieldName}`,
						suggestion: `Run ensureConstraints() to apply constraints`,
					},
				);
			}
		}
	}

	// ==========================================================================
	// Constraint Application Helpers (private)
	// ==========================================================================

	async #ensureUniqueConstraints<T extends Table<any>>(
		table: T,
		existingConstraints: {
			name: string;
			type: string;
			columns: string[];
		}[],
	): Promise<boolean> {
		const meta = getTableMeta(table);
		let applied = false;

		for (const fieldName of Object.keys(meta.fields)) {
			const fieldMeta = meta.fields[fieldName];
			if (fieldMeta.unique) {
				const hasUnique = existingConstraints.some(
					(c) =>
						c.type === "unique" &&
						c.columns.length === 1 &&
						c.columns[0] === fieldName,
				);

				if (!hasUnique) {
					// Preflight: check for duplicates
					await this.#preflightUnique(table.name, [fieldName]);

					// Apply constraint via unique index
					await this.#createIndex(table.name, [fieldName], true);
					applied = true;
				}
			}
		}

		return applied;
	}

	async #ensureForeignKeys<T extends Table<any>>(
		table: T,
		existingConstraints: {
			name: string;
			type: string;
			columns: string[];
			referencedTable?: string;
			referencedColumns?: string[];
		}[],
	): Promise<boolean> {
		const meta = getTableMeta(table);

		for (const ref of meta.references) {
			const hasFk = existingConstraints.some(
				(c) =>
					c.type === "foreign_key" &&
					c.columns.length === 1 &&
					c.columns[0] === ref.fieldName &&
					c.referencedTable === ref.table.name &&
					c.referencedColumns?.[0] === ref.referencedField,
			);

			if (!hasFk) {
				// SQLite cannot add FKs to existing tables
				throw new Error(
					`Adding foreign key constraints to existing SQLite tables requires table rebuild. ` +
						`Table "${table.name}" column "${ref.fieldName}" -> "${ref.table.name}"."${ref.referencedField}". ` +
						`Please use a manual migration.`,
				);
			}
		}

		return false;
	}

	async #preflightUnique(tableName: string, columns: string[]): Promise<void> {
		const columnList = columns.map(quoteIdent).join(", ");
		const sql = `SELECT ${columnList}, COUNT(*) as cnt FROM ${quoteIdent(tableName)} GROUP BY ${columnList} HAVING COUNT(*) > 1 LIMIT 1`;

		const result = this.#db.prepare(sql).all();

		if (result.length > 0) {
			const diagQuery = `SELECT ${columns.join(", ")}, COUNT(*) as cnt FROM ${tableName} GROUP BY ${columns.join(", ")} HAVING COUNT(*) > 1`;

			// Count total duplicates
			const countSql = `SELECT COUNT(*) as total FROM (${sql.replace(" LIMIT 1", "")}) t`;
			const countResult = this.#db.prepare(countSql).all();
			const violationCount = (countResult[0] as any)?.total ?? 1;

			throw new ConstraintPreflightError(
				`Cannot add UNIQUE constraint on "${tableName}"(${columns.join(", ")}): duplicate values exist`,
				{
					table: tableName,
					constraint: `unique:${columns.join(",")}`,
					violationCount,
					query: diagQuery,
				},
			);
		}
	}
}

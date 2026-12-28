/**
 * The SQLite driver, over any synchronous SQLite connection shaped like
 * better-sqlite3's: better-sqlite3 itself (@b9g/zen/sqlite) or Node's
 * built-in node:sqlite (@b9g/zen/node).
 */

import type {Driver, Table, View, EnsureResult} from "../zen.js";
import {isSQLBuiltin, isSQLIdentifier} from "../zen.js";
import {throwDriverError} from "./driver-errors.js";
import {
	ensureConstraints,
	ensureTable,
	ensureView,
	getColumns,
	type ColumnInfo,
	type SchemaConnection,
} from "./driver-schema.js";
import {decodeDriverValue, encodeDriverValue} from "./driver-values.js";
import {quoteIdent as quoteIdentDialect, resolveSQLBuiltin} from "./sql.js";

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
	#schema: SchemaConnection = {
		dialect: DIALECT,
		exec: async (sql) => this.#db.exec(sql),
		query: async (sql, params = []) =>
			this.#db.prepare(sql).all(...params) as Record<string, unknown>[],
	};

	constructor(db: SQLiteConnection) {
		this.#db = db;

		enableWAL(this.#db);

		// Every later statement waits for a lock instead of failing at once
		this.#db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT}`);

		// Enable foreign key constraints
		this.#db.exec("PRAGMA foreign_keys = ON");
	}

	#handleError(error: unknown): never {
		throwDriverError(error, DIALECT);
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

	encodeValue(value: unknown, fieldType: string): unknown {
		return encodeDriverValue(value, fieldType, DIALECT);
	}

	decodeValue(value: unknown, fieldType: string): unknown {
		return decodeDriverValue(value, fieldType, DIALECT);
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

	ensureTable<T extends Table<any>>(table: T): Promise<EnsureResult> {
		return ensureTable(this.#schema, table);
	}

	ensureView<T extends View<any>>(view: T): Promise<EnsureResult> {
		return ensureView(this.#schema, view);
	}

	ensureConstraints<T extends Table<any>>(table: T): Promise<EnsureResult> {
		return ensureConstraints(this.#schema, table);
	}

	getColumns(tableName: string): Promise<ColumnInfo[]> {
		return getColumns(this.#schema, tableName);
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
}

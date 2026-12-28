/**
 * Bun.SQL adapter for @b9g/zen
 *
 * Unified driver supporting PostgreSQL, MySQL, and SQLite via Bun's built-in SQL.
 * Zero dependencies - uses native Bun implementation.
 */

import {SQL} from "bun";
import type {Driver, Table, View, EnsureResult} from "./zen.js";
import {isSQLBuiltin, isSQLIdentifier} from "./zen.js";
import {throwDriverError} from "./impl/driver-errors.js";
import {
	ensureConstraints,
	ensureTable,
	ensureView,
	getColumns,
	type ColumnInfo,
	type SchemaConnection,
} from "./impl/driver-schema.js";
import {decodeDriverValue, encodeDriverValue} from "./impl/driver-values.js";
import {
	quoteIdent,
	resolveSQLBuiltin,
	placeholder,
	type SQLDialect,
} from "./impl/sql.js";

/**
 * How long a statement waits for another connection's lock, in milliseconds.
 * SQLite's own default is 0, which fails at once with "database is locked".
 */
const SQLITE_BUSY_TIMEOUT = 5000;

/**
 * Detect SQL dialect from URL.
 */
function detectDialect(url: string): SQLDialect {
	if (url.startsWith("postgres://") || url.startsWith("postgresql://")) {
		return "postgresql";
	}
	if (
		url.startsWith("mysql://") ||
		url.startsWith("mysql2://") ||
		url.startsWith("mariadb://")
	) {
		return "mysql";
	}
	// sqlite://, file:, :memory:, or plain filename
	return "sqlite";
}

/**
 * Build SQL from template parts using the appropriate placeholder style.
 * SQLite/MySQL use ?, PostgreSQL uses $1, $2, etc.
 * SQL symbols and identifiers are inlined directly; other values use placeholders.
 */
function buildSQL(
	strings: TemplateStringsArray,
	values: unknown[],
	dialect: SQLDialect,
): {sql: string; params: unknown[]} {
	let sql = strings[0];
	const params: unknown[] = [];

	for (let i = 0; i < values.length; i++) {
		const value = values[i];
		if (isSQLBuiltin(value)) {
			// Inline the symbol's SQL directly
			sql += resolveSQLBuiltin(value) + strings[i + 1];
		} else if (isSQLIdentifier(value)) {
			// Quote identifier per dialect
			sql += quoteIdent(value.name, dialect) + strings[i + 1];
		} else {
			// Add placeholder and keep value
			sql += placeholder(params.length + 1, dialect) + strings[i + 1];
			params.push(value);
		}
	}

	return {sql, params};
}

/**
 * Bun driver using Bun's built-in SQL.
 * Supports PostgreSQL, MySQL, and SQLite with automatic dialect detection.
 *
 * @example
 * import BunDriver from "@b9g/zen/bun";
 * import {Database} from "@b9g/zen";
 *
 * const driver = new BunDriver("postgres://localhost/mydb");
 * const db = new Database(driver);
 *
 * db.addEventListener("upgradeneeded", (e) => {
 *   e.waitUntil(runMigrations(e));
 * });
 *
 * await db.open(1);
 *
 * // When done:
 * await driver.close();
 */
export default class BunDriver implements Driver {
	readonly supportsReturning: boolean;
	#dialect: SQLDialect;
	#sql: SQL;
	#sqliteInit: Promise<void> | undefined;
	#schema: SchemaConnection;

	constructor(url: string, options?: Record<string, unknown>) {
		this.#dialect = detectDialect(url);
		this.#sql = new SQL(url, options as any);
		const query = async (sql: string, params: unknown[] = []) => {
			await this.#ensureSqliteInit();
			return await this.#sql.unsafe(sql, params as any[]);
		};
		this.#schema = {dialect: this.#dialect, exec: query, query};
		// MySQL doesn't support RETURNING, PostgreSQL and SQLite do
		this.supportsReturning = this.#dialect !== "mysql";
	}

	/**
	 * Ensure the SQLite connection has its busy timeout and foreign keys set.
	 * Called lazily on first query to avoid async constructor. Concurrent first
	 * queries share one promise, so none runs before both are set.
	 */
	#ensureSqliteInit(): Promise<void> {
		if (this.#dialect !== "sqlite") {
			return Promise.resolve();
		}
		this.#sqliteInit ??= this.#initSqlite().catch((error) => {
			this.#sqliteInit = undefined;
			throw error;
		});
		return this.#sqliteInit;
	}

	async #initSqlite(): Promise<void> {
		// Before any statement that needs a lock
		await this.#sql.unsafe(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT}`, []);
		// Enable foreign key enforcement for referential integrity
		await this.#sql.unsafe("PRAGMA foreign_keys = ON", []);
	}

	#handleError(error: unknown): never {
		throwDriverError(error, this.#dialect);
	}

	async all<T>(strings: TemplateStringsArray, values: unknown[]): Promise<T[]> {
		await this.#ensureSqliteInit();
		try {
			const {sql, params} = buildSQL(strings, values, this.#dialect);
			const result = await this.#sql.unsafe(sql, params as any[]);
			return result as T[];
		} catch (error) {
			this.#handleError(error);
		}
	}

	async get<T>(
		strings: TemplateStringsArray,
		values: unknown[],
	): Promise<T | null> {
		await this.#ensureSqliteInit();
		try {
			const {sql, params} = buildSQL(strings, values, this.#dialect);
			const result = await this.#sql.unsafe(sql, params as any[]);
			return (result[0] as T) ?? null;
		} catch (error) {
			this.#handleError(error);
		}
	}

	async run(strings: TemplateStringsArray, values: unknown[]): Promise<number> {
		await this.#ensureSqliteInit();
		try {
			const {sql, params} = buildSQL(strings, values, this.#dialect);
			const result = await this.#sql.unsafe(sql, params as any[]);
			// Bun.SQL: MySQL uses affectedRows, PostgreSQL/SQLite use count
			// MySQL has count property but it's always 0 for UPDATE
			if (this.#dialect === "mysql") {
				return (result as any).affectedRows ?? result.length;
			}
			return (result as any).count ?? result.length;
		} catch (error) {
			this.#handleError(error);
		}
	}

	async val<T>(
		strings: TemplateStringsArray,
		values: unknown[],
	): Promise<T | null> {
		await this.#ensureSqliteInit();
		try {
			const {sql, params} = buildSQL(strings, values, this.#dialect);
			const result = await this.#sql.unsafe(sql, params as any[]);
			if (result.length === 0) return null;
			const row = result[0] as Record<string, unknown>;
			const firstKey = Object.keys(row)[0];
			return row[firstKey] as T;
		} catch (error) {
			this.#handleError(error);
		}
	}

	async close(): Promise<void> {
		await this.#sql.close();
	}

	encodeValue(value: unknown, fieldType: string): unknown {
		return encodeDriverValue(value, fieldType, this.#dialect);
	}

	decodeValue(value: unknown, fieldType: string): unknown {
		return decodeDriverValue(value, fieldType, this.#dialect);
	}

	async transaction<T>(fn: (txDriver: Driver) => Promise<T>): Promise<T> {
		const dialect = this.#dialect;
		const handleError = this.#handleError.bind(this);
		const supportsReturning = this.supportsReturning;
		// Capture encode/decode methods for transaction driver
		const encodeValue = this.encodeValue.bind(this);
		const decodeValue = this.decodeValue.bind(this);

		// Bun.SQL's transaction() reserves a connection and provides a scoped SQL instance
		return await (this.#sql as any).transaction(async (txSql: any) => {
			// Create a transaction-bound driver that uses the transaction SQL
			const txDriver: Driver = {
				supportsReturning,
				encodeValue,
				decodeValue,
				all: async <R>(
					strings: TemplateStringsArray,
					values: unknown[],
				): Promise<R[]> => {
					try {
						const {sql, params} = buildSQL(strings, values, dialect);
						const result = await txSql.unsafe(sql, params as any[]);
						return result as R[];
					} catch (error) {
						return handleError(error);
					}
				},
				get: async <R>(
					strings: TemplateStringsArray,
					values: unknown[],
				): Promise<R | null> => {
					try {
						const {sql, params} = buildSQL(strings, values, dialect);
						const result = await txSql.unsafe(sql, params as any[]);
						return (result[0] as R) ?? null;
					} catch (error) {
						return handleError(error);
					}
				},
				run: async (
					strings: TemplateStringsArray,
					values: unknown[],
				): Promise<number> => {
					try {
						const {sql, params} = buildSQL(strings, values, dialect);
						const result = await txSql.unsafe(sql, params as any[]);
						return (
							(result as any).count ??
							(result as any).affectedRows ??
							result.length
						);
					} catch (error) {
						return handleError(error);
					}
				},
				val: async <R>(
					strings: TemplateStringsArray,
					values: unknown[],
				): Promise<R | null> => {
					try {
						const {sql, params} = buildSQL(strings, values, dialect);
						const result = await txSql.unsafe(sql, params as any[]);
						if (result.length === 0) return null;
						const row = result[0] as Record<string, unknown>;
						const firstKey = Object.keys(row)[0];
						return row[firstKey] as R;
					} catch (error) {
						return handleError(error);
					}
				},
				close: async () => {
					// No-op for transaction driver
				},
				transaction: async () => {
					throw new Error("Nested transactions are not supported");
				},
				getColumns: this.getColumns.bind(this),
				explain: this.explain.bind(this),
			};

			return await fn(txDriver);
		});
	}

	async withMigrationLock<T>(fn: () => Promise<T>): Promise<T> {
		await this.#ensureSqliteInit();
		if (this.#dialect === "postgresql") {
			// PostgreSQL: advisory lock
			const MIGRATION_LOCK_ID = 1952393421;
			await this.#sql.unsafe(`SELECT pg_advisory_lock($1)`, [
				MIGRATION_LOCK_ID,
			]);
			try {
				return await fn();
			} finally {
				await this.#sql.unsafe(`SELECT pg_advisory_unlock($1)`, [
					MIGRATION_LOCK_ID,
				]);
			}
		} else if (this.#dialect === "mysql") {
			// MySQL: named lock
			const LOCK_NAME = "zen_migration";
			const LOCK_TIMEOUT = 10;
			const result = await this.#sql.unsafe(`SELECT GET_LOCK(?, ?)`, [
				LOCK_NAME,
				LOCK_TIMEOUT,
			]);
			const acquired = (result as any)[0]?.["GET_LOCK(?, ?)"] === 1;

			if (!acquired) {
				throw new Error(
					`Failed to acquire migration lock after ${LOCK_TIMEOUT}s. Another migration may be in progress.`,
				);
			}

			try {
				return await fn();
			} finally {
				await this.#sql.unsafe(`SELECT RELEASE_LOCK(?)`, [LOCK_NAME]);
			}
		} else {
			// SQLite: exclusive transaction
			await this.#sql.unsafe("BEGIN EXCLUSIVE", []);
			try {
				const result = await fn();
				await this.#sql.unsafe("COMMIT", []);
				return result;
			} catch (error) {
				await this.#sql.unsafe("ROLLBACK", []);
				throw error;
			}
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
		await this.#ensureSqliteInit();
		const {sql, params} = buildSQL(strings, values, this.#dialect);
		const explainPrefix =
			this.#dialect === "sqlite" ? "EXPLAIN QUERY PLAN " : "EXPLAIN ";
		return (await this.#sql.unsafe(
			explainPrefix + sql,
			params as any[],
		)) as Record<string, unknown>[];
	}
}

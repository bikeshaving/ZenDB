/**
 * postgres.js adapter for @b9g/zen
 *
 * Provides a Driver implementation for postgres.js.
 * Uses connection pooling - call close() when done to end all connections.
 *
 * Requires: postgres
 */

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
	quoteIdent as quoteIdentDialect,
	resolveSQLBuiltin,
} from "./impl/sql.js";
import postgres from "postgres";

const DIALECT = "postgresql" as const;

/**
 * Quote an identifier using PostgreSQL double quotes.
 */
function quoteIdent(name: string): string {
	return quoteIdentDialect(name, DIALECT);
}

/**
 * Build SQL from template parts using $1, $2, etc. placeholders.
 * SQL symbols and identifiers are inlined directly; other values use placeholders.
 */
function buildSQL(
	strings: TemplateStringsArray,
	values: unknown[],
): {sql: string; params: unknown[]} {
	let sql = strings[0];
	const params: unknown[] = [];
	let paramIndex = 1;

	for (let i = 0; i < values.length; i++) {
		const value = values[i];
		if (isSQLBuiltin(value)) {
			sql += resolveSQLBuiltin(value) + strings[i + 1];
		} else if (isSQLIdentifier(value)) {
			sql += quoteIdent(value.name) + strings[i + 1];
		} else {
			sql += `$${paramIndex++}` + strings[i + 1];
			params.push(value);
		}
	}

	return {sql, params};
}

/**
 * Options for the postgres adapter.
 */
export interface PostgresOptions {
	/** Maximum number of connections in the pool (default: 10) */
	max?: number;
	/** Idle timeout in seconds before closing connections (default: 30) */
	idleTimeout?: number;
	/** Connection timeout in seconds (default: 30) */
	connectTimeout?: number;
}

/**
 * PostgreSQL driver using postgres.js.
 *
 * @example
 * import PostgresDriver from "@b9g/zen/postgres";
 * import {Database} from "@b9g/zen";
 *
 * const driver = new PostgresDriver("postgresql://localhost/mydb");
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
export default class PostgresDriver implements Driver {
	readonly supportsReturning = true;
	#sql: ReturnType<typeof postgres>;
	#schema: SchemaConnection = {
		dialect: DIALECT,
		exec: (sql) => this.#sql.unsafe(sql),
		query: (sql, params = []) => this.#sql.unsafe(sql, params as any[]),
	};

	constructor(url: string, options: PostgresOptions = {}) {
		this.#sql = postgres(url, {
			max: options.max ?? 10,
			idle_timeout: options.idleTimeout ?? 30,
			connect_timeout: options.connectTimeout ?? 30,
		});
	}

	#handleError(error: unknown): never {
		throwDriverError(error, DIALECT);
	}

	async all<T>(strings: TemplateStringsArray, values: unknown[]): Promise<T[]> {
		try {
			const {sql, params} = buildSQL(strings, values);
			const result = await this.#sql.unsafe<T[]>(sql, params as any[]);
			return result;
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
			const result = await this.#sql.unsafe<T[]>(sql, params as any[]);
			return result[0] ?? null;
		} catch (error) {
			return this.#handleError(error);
		}
	}

	async run(strings: TemplateStringsArray, values: unknown[]): Promise<number> {
		try {
			const {sql, params} = buildSQL(strings, values);
			const result = await this.#sql.unsafe(sql, params as any[]);
			return result.count;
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
			const result = await this.#sql.unsafe(sql, params as any[]);
			const row = result[0];
			if (!row) return null;
			const rowValues = Object.values(row as object);
			return rowValues[0] as T;
		} catch (error) {
			return this.#handleError(error);
		}
	}

	async close(): Promise<void> {
		await this.#sql.end();
	}

	encodeValue(value: unknown, fieldType: string): unknown {
		return encodeDriverValue(value, fieldType, DIALECT);
	}

	decodeValue(value: unknown, fieldType: string): unknown {
		return decodeDriverValue(value, fieldType, DIALECT);
	}

	async transaction<T>(fn: (txDriver: Driver) => Promise<T>): Promise<T> {
		const handleError = this.#handleError.bind(this);
		// Capture encode/decode methods for transaction driver
		const encodeValue = this.encodeValue.bind(this);
		const decodeValue = this.decodeValue.bind(this);

		const result = await this.#sql.begin(async (txSql) => {
			const txDriver: Driver = {
				supportsReturning: true,
				encodeValue,
				decodeValue,
				all: async <R>(
					strings: TemplateStringsArray,
					values: unknown[],
				): Promise<R[]> => {
					try {
						const {sql, params} = buildSQL(strings, values);
						const result = await txSql.unsafe<R[]>(sql, params as any[]);
						return result;
					} catch (error) {
						return handleError(error);
					}
				},
				get: async <R>(
					strings: TemplateStringsArray,
					values: unknown[],
				): Promise<R | null> => {
					try {
						const {sql, params} = buildSQL(strings, values);
						const result = await txSql.unsafe<R[]>(sql, params as any[]);
						return result[0] ?? null;
					} catch (error) {
						return handleError(error);
					}
				},
				run: async (
					strings: TemplateStringsArray,
					values: unknown[],
				): Promise<number> => {
					try {
						const {sql, params} = buildSQL(strings, values);
						const result = await txSql.unsafe(sql, params as any[]);
						return result.count;
					} catch (error) {
						return handleError(error);
					}
				},
				val: async <R>(
					strings: TemplateStringsArray,
					values: unknown[],
				): Promise<R | null> => {
					try {
						const {sql, params} = buildSQL(strings, values);
						const result = await txSql.unsafe(sql, params as any[]);
						const row = result[0];
						if (!row) return null;
						const rowValues = Object.values(row as object);
						return rowValues[0] as R;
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
		return result as T;
	}

	async withMigrationLock<T>(fn: () => Promise<T>): Promise<T> {
		const MIGRATION_LOCK_ID = 1952393421;

		await this.#sql`SELECT pg_advisory_lock(${MIGRATION_LOCK_ID})`;
		try {
			return await fn();
		} finally {
			await this.#sql`SELECT pg_advisory_unlock(${MIGRATION_LOCK_ID})`;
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
		return await this.#sql.unsafe<Record<string, unknown>[]>(
			`EXPLAIN ${sql}`,
			params as any[],
		);
	}
}

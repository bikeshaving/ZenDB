/**
 * Converts each database's constraint errors to ConstraintViolationError, the
 * same way for every driver of that database.
 */

import {ConstraintViolationError} from "./errors.js";
import type {SQLDialect} from "./sql.js";

type Violation = Pick<
	ConstraintViolationError,
	"kind" | "constraint" | "table" | "column"
>;

/** The violation an error reports, or undefined if it is another error. */
type ViolationParser = (error: any, message: string) => Violation | undefined;

const SQLITE_CONSTRAINT = 19;

const SQLITE_KINDS: Record<string, Violation["kind"]> = {
	// Primary keys are reported as UNIQUE too
	UNIQUE: "unique",
	"FOREIGN KEY": "foreign_key",
	"NOT NULL": "not_null",
	CHECK: "check",
};

const sqliteViolation: ViolationParser = (error, message) => {
	// better-sqlite3 and Bun name the result code in code. node:sqlite has it
	// in errcode, where an extended code keeps the primary one in its low byte.
	const isConstraint =
		String(error.code).startsWith("SQLITE_CONSTRAINT") ||
		(typeof error.errcode === "number" &&
			(error.errcode & 0xff) === SQLITE_CONSTRAINT);
	if (!isConstraint) return undefined;

	const type = message.match(
		/(UNIQUE|FOREIGN KEY|NOT NULL|CHECK) constraint failed/,
	)?.[1];
	const kind = type ? SQLITE_KINDS[type] : "unknown";
	// Example: "UNIQUE constraint failed: users.email"
	const target =
		kind === "unique" || kind === "not_null"
			? message.match(/constraint failed: (\w+)\.(\w+)/)
			: null;
	const [, table, column] = target ?? [];
	return {
		kind,
		constraint: table && `${table}.${column}`,
		table,
		column,
	};
};

const POSTGRES_KINDS: Record<string, Violation["kind"]> = {
	"23505": "unique",
	"23503": "foreign_key",
	"23514": "check",
	"23502": "not_null",
};

const postgresViolation: ViolationParser = (error) => {
	// postgres.js has the SQLSTATE in code, Bun.SQL in errno or code
	const kind = POSTGRES_KINDS[error.errno] ?? POSTGRES_KINDS[error.code];
	if (!kind) return undefined;
	return {
		kind,
		constraint: error.constraint_name || error.constraint,
		table: error.table_name || error.table,
		column: error.column_name || error.column,
	};
};

const MYSQL_KINDS: Record<string, Violation["kind"]> = {
	1062: "unique", // ER_DUP_ENTRY
	1451: "foreign_key", // ER_ROW_IS_REFERENCED_2
	1452: "foreign_key", // ER_NO_REFERENCED_ROW_2
	1048: "not_null", // ER_BAD_NULL_ERROR
	1364: "not_null", // ER_NO_DEFAULT_FOR_FIELD
	3819: "check", // ER_CHECK_CONSTRAINT_VIOLATED
};

const mysqlViolation: ViolationParser = (error, message) => {
	const kind = MYSQL_KINDS[error.errno];
	switch (kind) {
		case "unique": {
			// Example: "Duplicate entry 'value' for key 'table.index_name'"
			const constraint = message.match(/for key '([^']+)'/i)?.[1];
			const table = constraint?.includes(".")
				? constraint.split(".")[0]
				: undefined;
			return {kind, constraint, table, column: undefined};
		}
		case "foreign_key":
			// Example: "... a foreign key constraint fails (`db`.`table`, CONSTRAINT `name` ...)"
			return {
				kind,
				constraint: message.match(/CONSTRAINT `([^`]+)`/i)?.[1],
				table: message.match(/`([^`]+)`\.`([^`]+)`/)?.[2],
				column: undefined,
			};
		case "not_null":
			// Examples: "Column 'x' cannot be null", "Field 'x' doesn't have a default value"
			return {
				kind,
				constraint: undefined,
				table: undefined,
				column: message.match(/(?:Column|Field) '([^']+)'/i)?.[1],
			};
		case "check":
			// Example: "Check constraint 'name' is violated."
			return {
				kind,
				constraint: message.match(/constraint '([^']+)'/i)?.[1],
				table: undefined,
				column: undefined,
			};
		default:
			return undefined;
	}
};

const PARSERS: Record<SQLDialect, ViolationParser> = {
	sqlite: sqliteViolation,
	postgresql: postgresViolation,
	mysql: mysqlViolation,
};

/**
 * Rethrow a database error, as a ConstraintViolationError if it is one.
 */
export function throwDriverError(error: unknown, dialect: SQLDialect): never {
	if (error && typeof error === "object") {
		const message = (error as any).message || String(error);
		const violation = PARSERS[dialect](error, message);
		if (violation) {
			throw new ConstraintViolationError(message, violation, {cause: error});
		}
	}
	throw error;
}

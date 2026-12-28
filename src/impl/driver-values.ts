/**
 * Converts values to and from what each database stores, the same way for
 * every driver of that database.
 */

import type {SQLDialect} from "./sql.js";

/**
 * Encode a JS value for database insertion.
 * PostgreSQL drivers take dates and booleans as they are; SQLite and MySQL
 * need them converted.
 */
export function encodeDriverValue(
	value: unknown,
	fieldType: string,
	dialect: SQLDialect,
): unknown {
	if (value === null || value === undefined) {
		return value;
	}

	switch (fieldType) {
		case "datetime":
			if (
				dialect === "postgresql" ||
				!(value instanceof Date) ||
				isNaN(value.getTime())
			) {
				return value;
			}
			return dialect === "mysql"
				? // MySQL format: "YYYY-MM-DD HH:MM:SS.mmm" (no T, no Z)
					value.toISOString().replace("T", " ").slice(0, 23)
				: value.toISOString();

		case "boolean":
			return dialect === "postgresql" ? value : value ? 1 : 0;

		case "json":
			// PostgreSQL JSONB takes objects, but strings work everywhere
			return JSON.stringify(value);

		default:
			return value;
	}
}

/**
 * Decode a database value to JS.
 */
export function decodeDriverValue(
	value: unknown,
	fieldType: string,
	dialect: SQLDialect,
): unknown {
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
				// MySQL's "YYYY-MM-DD HH:MM:SS" is UTC but doesn't say so
				const date = new Date(
					dialect === "mysql" && !value.includes("T")
						? value.replace(" ", "T") + "Z"
						: value,
				);
				if (isNaN(date.getTime())) {
					throw new Error(
						`Invalid date value: "${value}" cannot be parsed as a valid date`,
					);
				}
				return date;
			}
			return value;

		case "boolean":
			if (dialect === "postgresql") {
				return value;
			}
			// SQLite/MySQL: 0/1 or "0"/"1"
			if (typeof value === "number") {
				return value !== 0;
			}
			if (typeof value === "string") {
				return value !== "0" && value !== "";
			}
			return value;

		case "json":
			// PostgreSQL JSONB arrives already parsed
			return typeof value === "string" ? JSON.parse(value) : value;

		default:
			return value;
	}
}

/**
 * better-sqlite3 adapter for @b9g/zen
 *
 * Provides a Driver implementation for better-sqlite3 (Node.js).
 * The connection is persistent - call close() when done.
 *
 * Requires: better-sqlite3. On Node 22.13 or later, @b9g/zen/node uses
 * Node's built-in SQLite instead and needs nothing installed.
 */

import Database from "better-sqlite3";
import {SQLiteDriverBase, sqlitePath} from "./impl/sqlite-driver.js";

/**
 * SQLite driver using better-sqlite3.
 *
 * @example
 * import SQLiteDriver from "@b9g/zen/sqlite";
 * import {Database} from "@b9g/zen";
 *
 * const driver = new SQLiteDriver("file:app.db");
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
export default class SQLiteDriver extends SQLiteDriverBase {
	constructor(url: string) {
		super(new Database(sqlitePath(url)));
	}
}

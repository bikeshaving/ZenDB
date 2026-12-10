/**
 * node:sqlite adapter for @b9g/zen
 *
 * Provides a Driver implementation for the SQLite built into Node.js
 * (22.13 and later, or 22.5 with --experimental-sqlite), so nothing needs
 * installing or compiling. The connection is persistent - call close()
 * when done.
 */

import {DatabaseSync} from "node:sqlite";
import {SQLiteDriverBase, sqlitePath} from "./impl/sqlite-driver.js";

/**
 * SQLite driver using Node's built-in node:sqlite.
 *
 * @example
 * import NodeDriver from "@b9g/zen/node";
 * import {Database} from "@b9g/zen";
 *
 * const driver = new NodeDriver("file:app.db");
 * const db = new Database(driver);
 * await db.open(1);
 *
 * // When done:
 * await driver.close();
 */
export default class NodeDriver extends SQLiteDriverBase {
	constructor(url: string) {
		super(new DatabaseSync(sqlitePath(url)));
	}
}

import {describe, test, expect} from "./node-test-utils.js";
import {
	expectedRounds,
	raceOpen,
	type DriverName,
} from "../../test/fixtures/sqlite-open-race.js";

// A race, so repeated
const ROUNDS = 20;

const drivers: DriverName[] = [];
try {
	const {default: SQLiteDriver} = await import("../sqlite.js");
	await new SQLiteDriver(":memory:").close();
	drivers.push("sqlite");
} catch {
	// better-sqlite3 not installed
}
try {
	await import("../node.js");
	drivers.push("node");
} catch {
	// node:sqlite not available in this Node
}

for (const driver of drivers) {
	describe(`@b9g/zen/${driver} startup race`, () => {
		test("processes opening one new file at once all succeed, and migrate it once", async () => {
			expect(await raceOpen(driver, ROUNDS)).toEqual(expectedRounds(ROUNDS));
		});
	});
}

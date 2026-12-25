import {test, expect} from "bun:test";
import {expectedRounds, raceOpen} from "./fixtures/sqlite-open-race.js";

// A race, so repeated
const ROUNDS = 20;

test("processes opening one new SQLite file at once all succeed, and migrate it once", async () => {
	expect(await raceOpen("bun", ROUNDS)).toEqual(expectedRounds(ROUNDS));
}, 60_000);

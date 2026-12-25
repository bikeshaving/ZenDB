/**
 * Opens one new SQLite file from several processes at the same moment.
 * Run as a script, this file is one of those processes.
 */

import {spawn} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";

export type DriverName = "bun" | "node" | "sqlite";

const SELF = fileURLToPath(import.meta.url);
const PROCESSES = 4;

/**
 * Each round, every process opens the same new file with a migration. Returns
 * each round's outcomes, sorted: "migrated", "opened" or an error's message.
 */
export async function raceOpen(
	driver: DriverName,
	rounds: number,
): Promise<string[][]> {
	const dir = mkdtempSync(join(tmpdir(), "zen-race-"));
	const children = Array.from({length: PROCESSES}, () =>
		spawn(process.execPath, [...process.execArgv, SELF, driver], {
			stdio: ["pipe", "pipe", "inherit"],
		}),
	);
	try {
		const lines = children.map((child) =>
			createInterface({input: child.stdout})[Symbol.asyncIterator](),
		);
		const readAll = () =>
			Promise.all(
				lines.map(async (line) => {
					const {value, done} = await line.next();
					if (done) throw new Error("A racing process exited early");
					return value as string;
				}),
			);

		await readAll(); // every process is ready
		const results: string[][] = [];
		for (let round = 0; round < rounds; round++) {
			const file = join(dir, `${round}.db`);
			for (const child of children) child.stdin.write(`${file}\n`);
			results.push((await readAll()).sort());
		}
		return results;
	} finally {
		for (const child of children) child.kill();
		rmSync(dir, {recursive: true, force: true});
	}
}

/** What every round should give: one process migrates, the rest just open. */
export function expectedRounds(rounds: number): string[][] {
	return Array.from({length: rounds}, () => [
		"migrated",
		...Array.from({length: PROCESSES - 1}, () => "opened"),
	]);
}

async function openOnce(name: DriverName, file: string): Promise<string> {
	const {Database} = await import("../../src/zen.js");
	const {default: Driver} = await import(`../../src/${name}.js`);
	try {
		const driver = new Driver(name === "bun" ? `sqlite://${file}` : file);
		try {
			const db = new Database(driver);
			let migrated = false;
			db.addEventListener("upgradeneeded", (event: any) => {
				migrated = true;
				event.waitUntil(
					(async () => {
						await db.exec`CREATE TABLE raced (id INTEGER)`;
						// Hold the lock long enough for the others to meet it
						await new Promise((resolve) => setTimeout(resolve, 20));
					})(),
				);
			});
			await db.open(1);
			return migrated ? "migrated" : "opened";
		} finally {
			await driver.close();
		}
	} catch (error) {
		return `error: ${(error as Error).message}`;
	}
}

if (process.argv[1] === SELF) {
	const name = process.argv[2] as DriverName;
	// Load the modules before reporting ready, so that opens start together
	await import("../../src/zen.js");
	await import(`../../src/${name}.js`);
	process.stdout.write("ready\n");
	for await (const file of createInterface({input: process.stdin})) {
		process.stdout.write(`${await openOnce(name, file)}\n`);
	}
}

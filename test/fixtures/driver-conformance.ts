/**
 * What every driver must do the same way: report constraint violations, and
 * detect and add constraints on existing tables. Runs under Bun and Node.
 */

import assert from "node:assert/strict";
import {table, view, z} from "../../src/zen.js";
import type {Driver, Table} from "../../src/zen.js";
import type {SQLDialect} from "../../src/impl/sql.js";

interface TestAPI {
	describe(name: string, fn: () => void): void;
	test(name: string, fn: () => Promise<void>): void;
}

const runId = Date.now().toString(36);
let tableId = 0;

export function driverConformance(
	{describe, test}: TestAPI,
	name: string,
	dialect: SQLDialect,
	createDriver: () => Driver | Promise<Driver>,
): void {
	const q = (id: string) => (dialect === "mysql" ? `\`${id}\`` : `"${id}"`);
	const uniqueName = (base: string) => `conf_${base}_${runId}_${tableId++}`;
	const run = (driver: Driver, sql: string) =>
		driver.run([sql] as unknown as TemplateStringsArray, []);

	const check = (title: string, fn: (driver: Driver) => Promise<void>) =>
		test(title, async () => {
			const driver = await createDriver();
			try {
				await fn(driver);
			} finally {
				await driver.close();
			}
		});

	const id = () => z.number().int().db.primary();
	const int = () => z.number().int();
	const str = () => z.string().max(100);

	/** A parent with a compound key, and its child without and with the FK. */
	async function compoundTables(driver: Driver) {
		const Parent = table(
			uniqueName("parent"),
			{a: int(), b: int()},
			{unique: [["a", "b"]]},
		);
		const childName = uniqueName("child");
		const fields = () => ({id: id(), a: int(), b: int()});
		const Child = table(childName, fields());
		const ChildWithFK = table(childName, fields(), {
			references: [{fields: ["a", "b"], table: Parent, as: "parent"}],
		});
		await driver.ensureTable!(Parent);
		return {Parent, Child, ChildWithFK};
	}

	async function singleTables(driver: Driver) {
		const Parent = table(uniqueName("parent"), {id: id()});
		const childName = uniqueName("child");
		const Child = table(childName, {id: id(), parentId: int()});
		const ChildWithFK = table(childName, {
			id: id(),
			parentId: int().db.references(Parent, "parent"),
		});
		await driver.ensureTable!(Parent);
		return {Parent, Child, ChildWithFK};
	}

	/** Once constraints are added, every later ensure must recognize them. */
	async function assertSettled(driver: Driver, t: Table<any>) {
		assert.deepEqual(await driver.ensureConstraints!(t), {applied: false});
		assert.deepEqual(await driver.ensureTable!(t), {applied: false});
	}

	describe(`[${name}] driver conformance`, () => {
		for (const [title, kind, values] of [
			["unique", "unique", "(2, 1, 'x', 1, 'taken')"],
			["primary key", "unique", "(1, 1, 'x', 1, 'b')"],
			["foreign key", "foreign_key", "(2, 99, 'x', 1, 'b')"],
			["not null", "not_null", "(2, 1, NULL, 1, 'b')"],
			["check", "check", "(2, 1, 'x', 0, 'b')"],
		]) {
			check(`reports a ${title} violation as ${kind}`, async (driver) => {
				const parent = q(uniqueName("p"));
				const child = q(uniqueName("c"));
				await run(driver, `CREATE TABLE ${parent} (id INTEGER PRIMARY KEY)`);
				await run(
					driver,
					`CREATE TABLE ${child} (
						id INTEGER PRIMARY KEY,
						parent_id INTEGER,
						required VARCHAR(100) NOT NULL,
						positive INTEGER CHECK (positive > 0),
						uniq VARCHAR(100) UNIQUE,
						FOREIGN KEY (parent_id) REFERENCES ${parent} (id)
					)`,
				);
				await run(driver, `INSERT INTO ${parent} VALUES (1)`);
				await run(
					driver,
					`INSERT INTO ${child} VALUES (1, 1, 'x', 1, 'taken')`,
				);
				const violation = {name: "ConstraintViolationError", kind};
				const insert = `INSERT INTO ${child} VALUES ${values}`;
				await assert.rejects(run(driver, insert), violation);
				await assert.rejects(
					driver.transaction((tx) => run(tx, insert)),
					violation,
				);
			});
		}

		check("recognizes the constraints it created", async (driver) => {
			const {ChildWithFK} = await compoundTables(driver);
			await driver.ensureTable!(ChildWithFK);
			await assertSettled(driver, ChildWithFK);

			const single = await singleTables(driver);
			await driver.ensureTable!(single.ChildWithFK);
			await assertSettled(driver, single.ChildWithFK);

			const Users = table(uniqueName("users"), {
				id: id(),
				email: str().db.unique(),
			});
			await driver.ensureTable!(Users);
			await assertSettled(driver, Users);
		});

		check("ensureTable reports a missing foreign key", async (driver) => {
			const {Parent, Child, ChildWithFK} = await singleTables(driver);
			await driver.ensureTable!(Child);
			await assert.rejects(driver.ensureTable!(ChildWithFK), {
				name: "SchemaDriftError",
				table: Child.name,
				drift: `missing fk:parentId->${Parent.name}.id`,
			});
		});

		check(
			"ensureTable reports a missing compound foreign key",
			async (driver) => {
				const {Parent, Child, ChildWithFK} = await compoundTables(driver);
				await driver.ensureTable!(Child);
				await assert.rejects(driver.ensureTable!(ChildWithFK), {
					name: "SchemaDriftError",
					table: Child.name,
					drift: `missing fk:(a,b)->${Parent.name}.(a,b)`,
				});
			},
		);

		check("ensureConstraints adds a unique constraint", async (driver) => {
			const name = uniqueName("users");
			await driver.ensureTable!(table(name, {id: id(), email: str()}));
			const Users = table(name, {id: id(), email: str().db.unique()});
			assert.deepEqual(await driver.ensureConstraints!(Users), {
				applied: true,
			});
			await assertSettled(driver, Users);
		});

		check(
			"ensureConstraints allows repeated NULLs, not repeated values",
			async (driver) => {
				const name = uniqueName("users");
				const row = (n: number, email: string) =>
					run(driver, `INSERT INTO ${q(name)} VALUES (${n}, ${email})`);
				await driver.ensureTable!(
					table(name, {id: id(), email: str().nullable()}),
				);
				const Users = table(name, {
					id: id(),
					email: str().nullable().db.unique(),
				});
				await row(1, "NULL");
				await row(2, "NULL");
				await row(3, "'same'");
				await row(4, "'same'");
				await assert.rejects(driver.ensureConstraints!(Users), {
					name: "ConstraintPreflightError",
					constraint: "unique:email",
					violationCount: 1,
				});
				await run(driver, `DELETE FROM ${q(name)} WHERE id = 4`);
				assert.deepEqual(await driver.ensureConstraints!(Users), {
					applied: true,
				});
			},
		);

		for (const [title, tables, constraint] of [
			["foreign key", singleTables, "fk:parentId->PARENT.id"],
			["compound foreign key", compoundTables, "fk:(a,b)->PARENT.(a,b)"],
		] as const) {
			check(`ensureConstraints adds a ${title}`, async (driver) => {
				const {Parent, Child, ChildWithFK} = await tables(driver);
				await driver.ensureTable!(Child);
				if (dialect === "sqlite") {
					await assert.rejects(driver.ensureConstraints!(ChildWithFK), {
						name: "EnsureError",
						message: /requires table rebuild/,
					});
					return;
				}

				const compound = tables === compoundTables;
				await run(
					driver,
					`INSERT INTO ${q(Child.name)} VALUES (1, 7${compound ? ", 8" : ""})`,
				);
				await assert.rejects(driver.ensureConstraints!(ChildWithFK), {
					name: "ConstraintPreflightError",
					constraint: constraint.replace("PARENT", Parent.name),
					violationCount: 1,
				});
				await run(
					driver,
					`INSERT INTO ${q(Parent.name)} VALUES (7${compound ? ", 8" : ""})`,
				);
				assert.deepEqual(await driver.ensureConstraints!(ChildWithFK), {
					applied: true,
				});
				await assertSettled(driver, ChildWithFK);
			});
		}

		check("ensureConstraints rejects a missing table", async (driver) => {
			const Missing = table(uniqueName("missing"), {id: id()});
			await assert.rejects(driver.ensureConstraints!(Missing), {
				name: "EnsureError",
				message: /does not exist/,
			});
		});

		check("ensureTable and ensureConstraints reject a view", async (driver) => {
			const Users = table(uniqueName("users"), {id: id(), age: int()});
			const Adults = view(uniqueName("adults"), Users)`
				WHERE ${Users.cols.age} >= ${18}
			`;
			const asTable = Adults as unknown as Table<any>;
			for (const ensure of ["ensureTable", "ensureConstraints"] as const) {
				await assert.rejects(driver[ensure]!(asTable), {
					message: /Cannot ensure view/,
				});
			}
		});

		if (dialect !== "mysql") {
			check("a partial unique index is not a constraint", async (driver) => {
				const name = uniqueName("users");
				await driver.ensureTable!(table(name, {id: id(), email: str()}));
				await run(
					driver,
					`CREATE UNIQUE INDEX ${q(`${name}_partial`)} ON ${q(name)} (email) WHERE id > 10`,
				);
				const Users = table(name, {id: id(), email: str().db.unique()});
				await assert.rejects(driver.ensureTable!(Users), {
					name: "SchemaDriftError",
					drift: "missing unique:email",
				});
			});
		}
	});
}

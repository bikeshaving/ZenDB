import {describe, test} from "node:test";
import type {Driver} from "../zen.js";
import type {SQLDialect} from "./sql.js";
import {driverConformance} from "../../test/fixtures/driver-conformance.js";

const drivers: [name: string, SQLDialect, url: string][] = [
	["sqlite", "sqlite", ":memory:"],
	["node", "sqlite", ":memory:"],
	[
		"postgres",
		"postgresql",
		"postgresql://testuser:testpass@localhost:15432/test_db",
	],
	["mysql", "mysql", "mysql://testuser:testpass@localhost:13306/test_db"],
];

for (const [name, dialect, url] of drivers) {
	let createDriver: () => Driver;
	try {
		const {default: DriverClass} = await import(`../${name}.js`);
		createDriver = () => new DriverClass(url);
		const driver = createDriver();
		await driver.run(["SELECT 1"] as unknown as TemplateStringsArray, []);
		await driver.close();
	} catch {
		continue; // not installed or not running; CI has them all
	}
	driverConformance({describe, test}, name, dialect, createDriver);
}

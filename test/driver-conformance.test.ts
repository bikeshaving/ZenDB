import {describe, test} from "bun:test";
import BunDriver from "../src/bun.js";
import {driverConformance} from "./fixtures/driver-conformance.js";

const dialects = [
	["sqlite", ":memory:"],
	["postgresql", "postgres://testuser:testpass@localhost:15432/test_db"],
	["mysql", "mysql://testuser:testpass@localhost:13306/test_db"],
] as const;

for (const [dialect, url] of dialects) {
	try {
		const driver = new BunDriver(url);
		await driver.run(["SELECT 1"] as unknown as TemplateStringsArray, []);
		await driver.close();
	} catch {
		continue; // not running; CI checks that every dialect is reachable
	}
	driverConformance(
		{describe, test},
		`bun ${dialect}`,
		dialect,
		() => new BunDriver(url),
	);
}

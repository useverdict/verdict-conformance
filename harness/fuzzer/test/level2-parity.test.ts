import { existsSync } from "node:fs";
import { expect, test } from "vitest";
import { generateNegativeCase } from "@useverdict/conformance";
import { createNegativeWorker, runNegativeCampaign } from "../src/negative.js";
import { runLevel2Campaign } from "../src/level2.js";
import { goBinary } from "../src/targets.js";
import * as targets from "../src/targets.js";
test("negative worker factory spawns real Go and TypeScript workers", async () => {
  const cases = Array.from({ length: 2 }, (_, i) => generateNegativeCase(`neg-real-${i}`));
  const ts = createNegativeWorker("ts");
  const go = existsSync(goBinary) ? createNegativeWorker("go") : undefined;
  try {
    for (const c of cases) {
      if (go) {
        const goResponse = await go.evaluate(c, 15000);
        expect(goResponse.id).toBe(c.id);
        expect(goResponse.ok).toBe(true);
      }
      const tsResponse = await ts.evaluate(c, 15000);
      expect(tsResponse.id).toBe(c.id);
      expect(tsResponse.ok).toBe(true);
    }
  } finally {
    await Promise.all([ts.close(), ...(go ? [go.close()] : [])]);
  }
});

test("SDK filters select the exact campaign targets", () => {
  const l1go = ["go-dynamic"];
  const l1ts = ["sqlite-split", "postgres-1to1"];
  const l2go = ["go-pgx", "go-stdsql", "go-sqlgen-inline"];
  const l2ts = ["postgres-mapped", "sqlite-mapped"];
  expect(targets.selectLevel1Targets("go")).toEqual(l1go);
  expect(targets.selectLevel1Targets("ts")).toEqual(l1ts);
  expect(targets.selectLevel1Targets("all")).toEqual([...l1go, ...l1ts]);
  expect(targets.selectLevel2Targets("go")).toEqual(l2go);
  expect(targets.selectLevel2Targets("ts")).toEqual(l2ts);
  expect(targets.selectLevel2Targets("all")).toEqual([...l2go, ...l2ts]);
});

test("TypeScript negative campaign runs only TypeScript", async () => {
  const result = await runNegativeCampaign({ seeds: 3, sdk: "ts", strict: true });
  expect(result.completed).toBe(3);
  expect(result.scores["ts-negative"].passed).toBe(3);
  expect(result.scores["go-negative"].passed + result.scores["go-negative"].failed).toBe(0);
});

test("Go-only Level 2 ignores explicit SQLite seeds", async () => {
  const summary = await runLevel2Campaign({ sdk: "go", pgSeeds: 0, sqliteSeeds: 5, aotSeeds: 0 });
  expect(summary.sqliteRequested).toBe(0);
  expect(summary.completed).toBe(0);
});

test("host SQL mutations use valid PostgreSQL policies", async () => {
  const cases = Array.from({ length: 120 }, (_, i) => generateNegativeCase(`neg-host-${i}`));
  const sqlCases = cases.filter((c) => c.inlineSql !== undefined);
  expect(sqlCases.length).toBeGreaterThan(0);
  const worker = createNegativeWorker("ts");
  try {
    for (const c of sqlCases) {
      expect(c.mutation).toBe("host-sql");
      expect(
        await worker.evaluate({ id: c.id, policyVd: c.policyVd, mutation: c.mutation }, 5000),
      ).toMatchObject({ ok: true, rejected: false });
      expect(await worker.evaluate(c, 5000)).toMatchObject({ ok: true, rejected: true });
    }
  } finally {
    await worker.close();
  }
});

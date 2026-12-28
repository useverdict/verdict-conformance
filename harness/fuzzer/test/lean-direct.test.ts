import { resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { runLevel1Campaign } from "../src/level1.js";
import { workspaceRoot } from "../src/targets.js";
import { runLevel2Campaign } from "../src/level2.js";

vi.mock("verdict-conformance-souffle", () => ({
  evaluateBatchWithSouffleAsync: () => {
    throw new Error("SDK campaign invoked Soufflé");
  },
  evaluateWithSouffle: () => {
    throw new Error("SDK campaign invoked Soufflé");
  },
}));

vi.mock("@useverdict/oracle", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@useverdict/oracle")>()),
  evaluateBundle: () => {
    throw new Error("SDK campaign invoked the TypeScript oracle");
  },
}));

test.skipIf(!process.env.VERDICT_TEST_POSTGRES_URL)(
  "released SDK campaigns use Lean directly for deductive and mapped-table results",
  async () => {
    const l1 = await runLevel1Campaign({ sdk: "ts", seeds: 1, aotSeeds: 0, workers: 1 });
    expect(l1.fatal).toBe(false);
    expect(l1.completed).toBe(1);
    expect(l1.scores["postgres-1to1"].passed).toBe(1);
    const l2 = await runLevel2Campaign({
      sdk: "ts",
      baseline: resolve(workspaceRoot, "conformance-baseline.json"),
      pgSeeds: 1,
      sqliteSeeds: 1,
      aotSeeds: 0,
      workers: 1,
    });
    expect(l2.fatal).toBe(false);
    expect(l2.completed).toBeGreaterThanOrEqual(2);
    expect(l2.scores["postgres-mapped"].passed + l2.scores["postgres-mapped"].skipped).toBe(
      l2.completed - 1,
    );
    expect(l2.scores["sqlite-mapped"].passed + l2.scores["sqlite-mapped"].skipped).toBe(1);
  },
  60000,
);

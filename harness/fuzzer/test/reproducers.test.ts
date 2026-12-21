import { existsSync, globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { evaluateBundle, validateSemanticBundle } from "@useverdict/oracle";
import type { SemanticBundle } from "@useverdict/oracle";
import { expect, test } from "vitest";
import { crossOperationMismatch } from "../src/level1.js";
import { diffRequestResults } from "../src/coordinator.js";
import { createNegativeWorker } from "../src/negative.js";
import { createLevel2Target, createTarget, workspaceRoot, goBinary } from "../src/targets.js";

const root = resolve(workspaceRoot, "reproducers");
const negativePath = "go-0.3.0-alpha.10/untyped-table-arg-panic.json";
function readFixture(path: string): SemanticBundle {
  return JSON.parse(readFileSync(resolve(root, path), "utf8")) as SemanticBundle;
}

for (const path of globSync("**/*.json", { cwd: root }).sort()) {
  if (path === negativePath) continue;
  test(`oracle evaluates ${path}`, () => {
    const bundle = readFixture(path);
    validateSemanticBundle(bundle);
    const expected = evaluateBundle(bundle);
    expect(expected).toHaveLength(bundle.requests.length);
    expect(crossOperationMismatch(bundle, expected)).toBeNull();
  });
}

test.skipIf(!process.env.VERDICT_TEST_POSTGRES_URL)(
  "fixed PostgreSQL regressions agree with the oracle",
  async () => {
    const goInline = existsSync(goBinary) ? createLevel2Target("go-sqlgen-inline") : undefined;
    const pg1to1 = createTarget("postgres-1to1");
    const pgMapped = createLevel2Target("postgres-mapped");
    const workers = [goInline, pg1to1, pgMapped].filter((w) => w !== undefined);
    const cases = [
      ...(goInline
        ? [{ path: "go-0.3.0-alpha.10/sqlgen-empty-allow-uuid.json", worker: goInline }]
        : []),
      { path: "ts-0.3.0-alpha.0/pg-parameter-count.json", worker: pg1to1 },
      { path: "ts-0.3.0-alpha.0/pg-outer-column-initplan.json", worker: pg1to1 },
      { path: "ts-0.3.0-alpha.0/pg-clause-scope.json", worker: pg1to1 },
      { path: "ts-0.3.0-alpha.1/pg-missing-relation.json", worker: pgMapped },
      { path: "ts-0.3.0-alpha.1/pg-missing-runtime-relation.json", worker: pgMapped },
    ];
    try {
      for (const { path, worker } of cases) {
        const bundle = readFixture(path);
        expect(
          diffRequestResults("oracle", evaluateBundle(bundle), path, await worker.evaluate(bundle)),
        ).toBeNull();
      }
    } finally {
      await Promise.all(workers.map((worker) => worker.close()));
    }
  },
  30000,
);

test("fixed SQLite regressions agree with the oracle", async () => {
  const cases = [
    {
      path: "ts-0.3.0-alpha.0/sqlite-bigint-global.json",
      worker: createTarget("sqlite-split"),
    },
    {
      path: "ts-0.3.0-alpha.0/sqlite-subquery-comparison.json",
      worker: createLevel2Target("sqlite-mapped"),
    },
  ];
  try {
    for (const { path, worker } of cases) {
      const bundle = readFixture(path);
      expect(
        diffRequestResults("oracle", evaluateBundle(bundle), path, await worker.evaluate(bundle)),
      ).toBeNull();
    }
  } finally {
    await Promise.all(cases.map(({ worker }) => worker.close()));
  }
}, 30000);

test.skipIf(!process.env.VERDICT_TEST_POSTGRES_URL || !existsSync(goBinary))(
  "Go rejects the fixed untyped table argument without panicking",
  async () => {
    const fixture = JSON.parse(readFileSync(resolve(root, negativePath), "utf8"));
    const worker = createNegativeWorker("go");
    try {
      expect(
        await worker.evaluate({ ...fixture, mutation: "untyped-table-arg" }, 15000),
      ).toMatchObject({ ok: true, rejected: true });
    } finally {
      await worker.close();
    }
  },
  30000,
);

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
    const cases = [
      ...(existsSync(goBinary)
        ? [
            {
              path: "go-0.3.0-alpha.10/sqlgen-empty-allow-uuid.json",
              worker: createLevel2Target("go-sqlgen-inline"),
            },
          ]
        : []),
      {
        path: "ts-0.3.0-alpha.0/pg-parameter-count.json",
        worker: createTarget("postgres-1to1"),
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
  },
  30000,
);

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

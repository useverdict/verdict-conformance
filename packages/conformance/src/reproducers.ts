import { readFileSync } from "node:fs";
import { evaluateBundle, validateSemanticBundle } from "@useverdict/oracle";
import type { RequestResult, SemanticBundle } from "@useverdict/oracle";
import { BundleWorker, diffRequestResults } from "./worker.js";
import type { WorkerCommand } from "./worker.js";
import { createNegativeWorker, declaresUntypedTableArg } from "./negative.js";
import type { NegativeCase } from "./negative.js";

const TS_FIXTURES = [
  { name: "pg-parameter-count", backend: "postgres-1to1" },
  { name: "pg-outer-column-initplan", backend: "postgres-1to1" },
  { name: "pg-clause-scope", backend: "postgres-1to1" },
  { name: "sqlite-bigint-global", backend: "sqlite-split" },
  { name: "pg-missing-relation", backend: "postgres-mapped" },
  { name: "pg-missing-runtime-relation", backend: "postgres-mapped" },
  { name: "sqlite-subquery-comparison", backend: "sqlite-mapped" },
] as const;

const TS_BACKENDS = new Set<string>([
  "postgres-1to1",
  "sqlite-split",
  "postgres-mapped",
  "sqlite-mapped",
]);

/** Replay the fixed SDK regressions shipped with the installed package. */
export async function runReproducers(options: {
  suite: "go" | "ts";
  workers: WorkerCommand[];
  negativeWorkers?: WorkerCommand[];
}) {
  if (!options.workers.length) throw new Error("At least one worker is required");
  if (options.suite === "go" && !options.negativeWorkers?.length)
    throw new Error("Go suite requires a negative worker");
  const read = (name: string) =>
    JSON.parse(readFileSync(new URL("../fixtures/" + name + ".json", import.meta.url), "utf8"));

  if (options.suite === "ts") {
    const assignments = options.workers.map((command) => ({
      command,
      fixtures: TS_BACKENDS.has(command.name)
        ? TS_FIXTURES.filter((fixture) => fixture.backend === command.name)
        : TS_FIXTURES,
    }));
    const prepared = new Map<string, { bundle: SemanticBundle; expected: RequestResult[] }>();
    for (const { fixtures } of assignments) {
      for (const fixture of fixtures) {
        if (prepared.has(fixture.name)) continue;
        const bundle: SemanticBundle = read(fixture.name);
        validateSemanticBundle(bundle);
        prepared.set(fixture.name, { bundle, expected: evaluateBundle(bundle) });
      }
    }
    let completed = 0;
    for (const { command, fixtures } of assignments) {
      if (!fixtures.length) continue;
      const worker = new BundleWorker(command.executable, command.args, command.name, command.cwd);
      try {
        for (const fixture of fixtures) {
          const { bundle, expected } = prepared.get(fixture.name)!;
          const mismatch = diffRequestResults(
            "oracle",
            expected,
            command.name,
            await worker.evaluate(bundle),
          );
          if (mismatch) throw new Error(fixture.name + ": " + mismatch);
          completed++;
        }
      } finally {
        await worker.close();
      }
    }
    if (completed === 0) throw new Error("No reproducer fixtures matched the supplied workers");
    return { completed, fatal: false };
  }

  const name = "sqlgen-empty-allow-uuid";
  const bundle: SemanticBundle = read(name);
  validateSemanticBundle(bundle);
  const expected = evaluateBundle(bundle);
  let completed = 0;
  for (const command of options.workers) {
    const worker = new BundleWorker(command.executable, command.args, command.name, command.cwd);
    try {
      const mismatch = diffRequestResults(
        "oracle",
        expected,
        command.name,
        await worker.evaluate(bundle),
      );
      if (mismatch) throw new Error(name + ": " + mismatch);
      completed++;
    } finally {
      await worker.close();
    }
  }
  const fixture: NegativeCase = {
    ...read("untyped-table-arg-panic"),
    mutation: "untyped-table-arg",
  };
  if (!declaresUntypedTableArg(fixture.policyVd))
    throw new Error("Invalid untyped-table-arg-panic fixture");
  for (const command of options.negativeWorkers ?? []) {
    const worker = createNegativeWorker(command);
    try {
      const response = await worker.evaluate(fixture, 15000);
      if (!response.ok || !response.rejected)
        throw new Error("untyped-table-arg-panic: " + JSON.stringify(response));
      completed++;
    } finally {
      await worker.close();
    }
  }
  return { completed, fatal: false };
}

import { readFileSync } from "node:fs";
import { evaluateBundle, validateSemanticBundle } from "@useverdict/oracle";
import type { SemanticBundle } from "@useverdict/oracle";
import { BundleWorker, diffRequestResults } from "./worker.js";
import type { WorkerCommand } from "./worker.js";
import { createNegativeWorker, declaresUntypedTableArg } from "./negative.js";
import type { NegativeCase } from "./negative.js";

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
  const name = options.suite === "go" ? "sqlgen-empty-allow-uuid" : "pg-parameter-count";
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
  if (options.suite === "go") {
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
  }
  return { completed, fatal: false };
}

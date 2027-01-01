import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { BloodOracle } from "./blood-oracle.js";
import type { FrontendRequest } from "./blood-oracle.js";
import { Prng } from "./prng.js";
import { FrontendWorker } from "./worker.js";
import type { WorkerCommand } from "./worker.js";

type Case = FrontendRequest & { name: string; accepted?: boolean; syntaxOnlyCheck?: boolean };
export function frontendCases(seeds = 200, prefix = "frontend"): Case[] {
  const fixtures: Case[] = JSON.parse(
    readFileSync(new URL("../fixtures/frontend/cases.json", import.meta.url), "utf8"),
  );
  const cases = [...fixtures];
  for (let i = 0; i < seeds; i++) {
    const rng = new Prng(prefix + i);
    const base = rng.pick(fixtures);
    const pos = rng.int(0, base.policyVd.length);
    const change = rng.pick(["", " ", ")", ";", " #x", ":", "/*", "_", "0", '"']);
    cases.push({
      ...base,
      name: prefix + i,
      accepted: undefined,
      syntaxOnlyCheck: false,
      policyVd: base.policyVd.slice(0, pos) + change + base.policyVd.slice(pos + rng.int(0, 2)),
    });
  }
  return cases;
}

export async function runFrontend(options: {
  workers: WorkerCommand[];
  dialect?: "postgres" | "sqlite";
  syntaxOnlyWorkers?: WorkerCommand[];
  wasm?: string;
  oracle?: Pick<BloodOracle, "checkFrontend" | "close">;
  seeds?: number;
  seedPrefix?: string;
}) {
  const oracle = options.oracle ?? new BloodOracle("sqlite", options.wasm);
  const cases = frontendCases(options.seeds, options.seedPrefix);
  const issues: string[] = [];
  let signatures: unknown;
  const workers = [
    ...options.workers.map((command) => ({ command, syntax: false })),
    ...(options.syntaxOnlyWorkers ?? []).map((command) => ({ command, syntax: true })),
  ].map(({ command, syntax }) => ({
    name: command.name,
    syntax,
    worker: new FrontendWorker(command),
  }));
  const skipped: string[] = [];
  const legacy =
    oracle instanceof BloodOracle &&
    oracle.checkFrontend({ policyVd: "p(1);", hostMode: "mapped" }).accepted;
  let completed = 0;
  try {
    for (const { name, accepted, syntaxOnlyCheck, ...source } of cases) {
      if (legacy && (source.hostMode || name === "verify")) {
        skipped.push(name);
        continue;
      }
      completed++;
      const req = {
        dialect: options.dialect ?? ("sqlite" as const),
        synthesizeUndeclaredFacts: false,
        ...source,
      };
      const expected = oracle.checkFrontend(req);
      if (name.startsWith("tags-") && expected.accepted) {
        const current = [expected.describe.predicates, expected.describe.predicateSignatures];
        if (signatures && !isDeepStrictEqual(signatures, current))
          issues.push(name + " changed predicate signatures");
        signatures = current;
      }
      if (accepted !== undefined && accepted !== expected.accepted)
        issues.push(name + " fixture: " + JSON.stringify(expected));
      for (const { worker, name: label, syntax } of workers) {
        if (syntax && !syntaxOnlyCheck) continue;
        const actual = await worker.frontend(req);
        if (
          actual.accepted !== expected.accepted ||
          (!syntax &&
            expected.accepted &&
            actual.accepted &&
            !isDeepStrictEqual(
              legacy ? { dataInvariants: [], ...expected.describe } : expected.describe,
              legacy ? { dataInvariants: [], ...actual.describe } : actual.describe,
            ))
        )
          issues.push(label + " " + name + ": " + JSON.stringify({ req, expected, actual }));
      }
    }
  } finally {
    oracle.close();
    await Promise.all(workers.map((w) => w.worker.close()));
  }
  return { completed, skipped, issues, fatal: issues.length > 0 };
}

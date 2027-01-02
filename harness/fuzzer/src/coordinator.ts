import { execFileSync } from "node:child_process";
import type { WorkerResponse } from "@useverdict/oracle";
import {
  BundleWorker as LeanSpecWorker,
  diffRequestResults,
  generateBundle,
  generateInvariantCases,
  generateScriptBundle,
  campaignLevel2Bundle,
  shrinkBundle,
} from "@useverdict/conformance";
import type { ShrinkStats } from "@useverdict/conformance";
export type {
  TargetOperationResult,
  TargetRequestResult,
  WorkerResponseFor,
  TargetWorkerResponse,
} from "@useverdict/conformance";
export {
  BundleWorker as LeanSpecWorker,
  WorkerFailure,
  diffRequestResults,
} from "@useverdict/conformance";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateBundle,
  evaluateScript,
  scriptSnapshots,
  holdsDataInvariants,
  validateSemanticBundle,
} from "@useverdict/oracle";
import type { RequestResult, SemanticBundle, ScriptBundle } from "@useverdict/oracle";
import { evaluateBatchWithSouffleAsync, evaluateWithSouffle } from "verdict-conformance-souffle";

/** Resolve the compiled Lean `verdict-spec` binary from env or workspace root. */
export function resolveLeanSpecBinary(explicitPath?: string): string {
  if (explicitPath) return explicitPath;
  if (process.env.VERDICT_SPEC_BIN) return process.env.VERDICT_SPEC_BIN;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "../../../lean/verdict-spec/.lake/build/bin/verdict-spec"),
    resolve(process.cwd(), "lean/verdict-spec/.lake/build/bin/verdict-spec"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "Lean verdict-spec binary not found; build lean/verdict-spec with `lake build` or set VERDICT_SPEC_BIN",
  );
}

/**
 * Pool of persistent `verdict-spec --stdio` worker subprocesses.
 */
export class LeanSpecPool {
  private readonly workers: LeanSpecWorker[];
  private cursor = 0;

  constructor(size: number, executable?: string) {
    const bin = resolveLeanSpecBinary(executable);
    const count = Math.max(1, size);
    this.workers = Array.from({ length: count }, () => new LeanSpecWorker(bin));
  }

  evaluate(bundle: SemanticBundle): Promise<RequestResult[]> {
    const worker = this.workers[this.cursor++ % this.workers.length]!;
    return worker.evaluate(bundle);
  }

  evaluateScript(bundle: ScriptBundle) {
    return this.workers[this.cursor++ % this.workers.length]!.evaluateScript(bundle);
  }
  async close(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.close()));
  }
}

export type TriadDiscrepancy = {
  seed: string;
  level: "deductive" | "physical-sql";
  summary: string;
  originalBundle: SemanticBundle;
  minimizedBundle?: SemanticBundle;
  shrinkStats?: ShrinkStats;
};

export type TriadCampaignOptions = {
  level1Count: number;
  level2Count: number;
  seedPrefix?: string;
  workers?: number;
  batchSize?: number;
  leanBin?: string;
  shrinkOnFailure?: boolean;
  onProgress?: (progress: { completed: number; total: number; elapsedMs: number }) => void;
};

export type TriadCampaignSummary = {
  level1Seeds: number;
  level2Seeds: number;
  totalSeeds: number;
  elapsedMs: number;
  discrepancies: TriadDiscrepancy[];
};

type SeedTask = {
  seed: string;
  level: "deductive" | "physical-sql";
  profile?: number;
};

/**
 * Execute a parallel Oracle Triad campaign across Lean 4 `verdict-spec --stdio`,
 * in-process `@useverdict/oracle`, and batched 64-bit Soufflé.
 */
export async function runTriadCampaign(
  options: TriadCampaignOptions,
): Promise<TriadCampaignSummary> {
  const startMs = Date.now();
  const seedPrefix = options.seedPrefix ?? "triad";
  const workerCount = Math.max(1, options.workers ?? Math.min(availableParallelism(), 8));
  const batchSize = Math.max(1, options.batchSize ?? 3);
  const shrinkOnFailure = options.shrinkOnFailure ?? true;

  const tasks: SeedTask[] = [];
  for (let i = 0; i < options.level1Count; i++) {
    tasks.push({ seed: `${seedPrefix}-l1-${i}`, level: "deductive" });
  }
  for (let i = 0; i < options.level2Count; i++) {
    tasks.push({ seed: `${seedPrefix}-l2-${i}`, level: "physical-sql", profile: i % 3 });
  }

  const batches: SeedTask[][] = [];
  for (let i = 0; i < tasks.length; i += batchSize) {
    batches.push(tasks.slice(i, i + batchSize));
  }

  checkInvariantParity(options.leanBin, seedPrefix);
  const leanPool = new LeanSpecPool(workerCount, options.leanBin);
  const discrepancies: TriadDiscrepancy[] = [];
  let nextBatchIndex = 0;
  let completed = 0;
  let stopEarly = false;

  try {
    const workerLoop = async (): Promise<void> => {
      while (!stopEarly) {
        const batchIdx = nextBatchIndex++;
        if (batchIdx >= batches.length) return;
        const batchTasks = batches[batchIdx]!;
        const bundles = batchTasks.map((task) =>
          task.profile === 1
            ? campaignLevel2Bundle(task.seed, "pg", true)
            : task.profile === 2
              ? campaignLevel2Bundle(task.seed, "sqlite", true)
              : generateBundle({
                  seed: task.seed,
                  level: task.level,
                  allowDerivedNegation: true,
                  extendedOperations: true,
                }),
        );

        const scripts = batchTasks.map((t) =>
          generateScriptBundle(t.seed, t.level === "physical-sql", true),
        );
        const [leanScripts, leanResults, souffleResults] = await Promise.all([
          Promise.all(scripts.map((s) => leanPool.evaluateScript(s))),
          Promise.all(bundles.map((bundle) => leanPool.evaluate(bundle))),
          evaluateBatchWithSouffleAsync([...bundles, ...scripts.flatMap(scriptSnapshots)]),
        ]);
        const tsResults = bundles.map(evaluateBundle);
        let offset = bundles.length;
        for (const [index, script] of scripts.entries()) {
          const expected = evaluateScript(script);
          const issue =
            diffRequestResults("oracle", expected, "lean", leanScripts[index]!) ??
            diffRequestResults(
              "oracle",
              expected,
              "souffle",
              souffleResults.slice(offset, offset + expected.length).flat(),
            );
          if (issue)
            throw Error("Script " + script.seed + " " + issue + " " + JSON.stringify(script));
          offset += expected.length;
        }
        for (let i = 0; i < bundles.length; i++) {
          const bundle = bundles[i]!;
          const tsRes = tsResults[i]!;
          const souffleRes = souffleResults[i]!;
          const leanRes = leanResults[i]!;

          const leanVsTs = diffRequestResults("lean", leanRes, "ts-oracle", tsRes);
          const leanVsSouffle = diffRequestResults("lean", leanRes, "souffle", souffleRes);
          const tsVsSouffle = diffRequestResults("ts-oracle", tsRes, "souffle", souffleRes);

          const mismatch = leanVsTs ?? leanVsSouffle ?? tsVsSouffle;
          if (mismatch) {
            stopEarly = true;
            const discrepancy: TriadDiscrepancy = {
              seed: bundle.seed,
              level: bundle.level,
              summary: mismatch,
              originalBundle: bundle,
            };
            if (shrinkOnFailure) {
              const shrunk = await shrinkBundle(bundle, {
                isFailing: async (candidate) => {
                  const tsCandidate = evaluateBundle(candidate);
                  if (leanVsTs) {
                    const leanCandidate = await leanPool.evaluate(candidate);
                    return (
                      diffRequestResults("lean", leanCandidate, "ts-oracle", tsCandidate) !== null
                    );
                  }
                  const souffleCandidate = evaluateWithSouffle(candidate);
                  return (
                    diffRequestResults("ts-oracle", tsCandidate, "souffle", souffleCandidate) !==
                    null
                  );
                },
                verifyFinal: async (candidate) => {
                  const [leanFinal, souffleFinal] = await Promise.all([
                    leanPool.evaluate(candidate),
                    Promise.resolve(evaluateWithSouffle(candidate)),
                  ]);
                  const tsFinal = evaluateBundle(candidate);
                  return (
                    diffRequestResults("lean", leanFinal, "ts-oracle", tsFinal) !== null ||
                    diffRequestResults("lean", leanFinal, "souffle", souffleFinal) !== null
                  );
                },
              });
              discrepancy.minimizedBundle = shrunk.bundle;
              discrepancy.shrinkStats = shrunk.stats;
            }
            discrepancies.push(discrepancy);
            return;
          }
        }

        completed += bundles.length;
        options.onProgress?.({
          completed,
          total: tasks.length,
          elapsedMs: Date.now() - startMs,
        });
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(workerCount, Math.max(1, batches.length)) }, () =>
        workerLoop(),
      ),
    );
  } finally {
    await leanPool.close();
  }

  return {
    level1Seeds: options.level1Count,
    level2Seeds: options.level2Count,
    totalSeeds: tasks.length,
    elapsedMs: Date.now() - startMs,
    discrepancies,
  };
}

/** Evaluate a modeled regression variant using the same Lean reference. */
export function evaluateLeanSync(bundle: SemanticBundle): RequestResult[] {
  const response = JSON.parse(
    execFileSync(resolveLeanSpecBinary(), ["--stdio"], {
      input: JSON.stringify({ id: bundle.seed, bundle }) + "\n",
      encoding: "utf8",
    }),
  ) as WorkerResponse;
  if (!response.ok) throw new Error(response.error.message);
  return response.requests;
}

/** Compare both reference implementations on valid, stale and invalid invariant inputs. */
export function checkInvariantParity(binary?: string, seedPrefix = "triad") {
  const cases = generateInvariantCases({ seeds: 1, seedPrefix });
  const invalid = structuredClone(cases[0]!);
  invalid.dataInvariants![0]!.conclusion = [
    { kind: "atom", predicate: "eligible", terms: [{ kind: "var", name: "x", typeName: "User" }] },
  ];
  cases.push(invalid);
  const responses = execFileSync(resolveLeanSpecBinary(binary), ["--stdio"], {
    input: cases.map((bundle, i) => JSON.stringify({ id: String(i), bundle })).join("\n") + "\n",
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  })
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as WorkerResponse & { holdsDataInvariants?: boolean[] });
  if (responses.length !== cases.length) throw Error("Missing Lean invariant response");
  for (const [i, bundle] of cases.entries()) {
    const response = responses[i]!;
    let valid = true;
    try {
      validateSemanticBundle(bundle);
    } catch {
      valid = false;
    }
    if (response.id !== String(i) || response.ok !== valid || valid !== (bundle !== invalid))
      throw Error("Invariant validation mismatch " + bundle.seed);
    if (!response.ok) continue;
    const holds = bundle.requests.map((r) => holdsDataInvariants(bundle, r));
    if (
      JSON.stringify(holds) !== JSON.stringify(response.holdsDataInvariants) ||
      diffRequestResults("Lean", response.requests, "oracle", evaluateBundle(bundle))
    )
      throw Error("Invariant evaluation mismatch " + bundle.seed);
  }
}

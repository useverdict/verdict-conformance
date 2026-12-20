import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { evaluateBundle } from "@useverdict/oracle";
import type {
  OperationResult,
  RequestResult,
  SemanticBundle,
  WorkerResponse,
} from "@useverdict/oracle";
import { evaluateBatchWithSouffleAsync, evaluateWithSouffle } from "verdict-conformance-souffle";
import { generateBundle } from "./generator.js";
import { shrinkBundle } from "./shrinker.js";
import type { ShrinkStats } from "./shrinker.js";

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

export class WorkerFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Production workers can report a documented capability limit for an individual operation. */
export type TargetOperationResult = OperationResult | { kind: "unsupported"; reason: string };
export type TargetRequestResult = {
  id: string;
  operations: { id: string; result: TargetOperationResult }[];
};
export type WorkerResponseFor<R extends TargetRequestResult> =
  | { id: string; ok: true; requests: R[] }
  | Extract<WorkerResponse, { ok: false }>;
export type TargetWorkerResponse = WorkerResponseFor<TargetRequestResult>;

/**
 * Persistent NDJSON stdio client for one `verdict-spec --stdio` subprocess.
 */
export class LeanSpecWorker<R extends TargetRequestResult = RequestResult> {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    string,
    { resolve: (value: R[]) => void; reject: (error: Error) => void }
  >();
  private nextId = 0;
  private stderr = "";
  private closed = false;

  constructor(executable: string, args = ["--stdio"], label = "verdict-spec") {
    this.child = spawn(executable, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let response: WorkerResponseFor<R>;
      try {
        response = JSON.parse(line) as WorkerResponseFor<R>;
      } catch (error) {
        this.failAll(new Error(`Invalid JSON from ${label}: ${String(error)}`));
        return;
      }
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      if (response.ok) {
        entry.resolve(response.requests);
      } else {
        entry.reject(new WorkerFailure(response.error.code, response.error.message));
      }
    });
    this.child.on("error", (error) => this.failAll(error));
    this.child.on("close", (code, signal) => {
      if (!this.closed && this.pending.size > 0) {
        this.failAll(
          new Error(
            `${label} exited unexpectedly (code=${code}, signal=${signal}): ${this.stderr.trim()}`,
          ),
        );
      }
    });
  }

  evaluate(bundle: SemanticBundle): Promise<R[]> {
    if (this.closed) return Promise.reject(new Error("LeanSpecWorker is closed"));
    const id = `req_${this.nextId++}`;
    return new Promise<R[]>((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      const payload = JSON.stringify({ id, bundle }) + "\n";
      this.child.stdin.write(payload, (error) => {
        if (error) {
          this.pending.delete(id);
          rejectPromise(error);
        }
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end();
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolvePromise();
      }, 2000);
      this.child.once("close", () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
  }

  private failAll(error: Error): void {
    for (const [, entry] of this.pending) entry.reject(error);
    this.pending.clear();
  }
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

  async close(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.close()));
  }
}

/**
 * Compare two canonical RequestResult arrays and return a concise mismatch description, or null.
 */
export function diffRequestResults(
  leftLabel: string,
  left: TargetRequestResult[],
  rightLabel: string,
  right: TargetRequestResult[],
  allowUnsupportedTarget = false,
): string | null {
  if (left.length !== right.length) {
    return `${leftLabel} returned ${left.length} requests vs ${rightLabel} returned ${right.length}`;
  }
  for (let r = 0; r < left.length; r++) {
    const lr = left[r]!;
    const rr = right[r]!;
    if (lr.id !== rr.id || lr.operations.length !== rr.operations.length) {
      return `Request ${r} shape mismatch between ${leftLabel} and ${rightLabel}`;
    }
    for (let o = 0; o < lr.operations.length; o++) {
      const lo = lr.operations[o]!;
      const ro = rr.operations[o]!;
      if (lo.result.kind === "unsupported")
        return `Reference ${leftLabel} returned unsupported at request=${lr.id} op=${lo.id}`;
      if (
        lo.id === ro.id &&
        ro.result.kind === "unsupported" &&
        allowUnsupportedTarget &&
        typeof ro.result.reason === "string" &&
        ro.result.reason.trim()
      )
        continue;
      if (
        lo.id !== ro.id ||
        ro.result.kind === "unsupported" ||
        !isDeepStrictEqual(lo.result, ro.result)
      ) {
        return `Mismatch at request=${lr.id} op=${lo.id}: ${leftLabel}=${JSON.stringify(lo.result)} vs ${rightLabel}=${JSON.stringify(ro.result)}`;
      }
    }
  }
  return null;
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
    tasks.push({ seed: `${seedPrefix}-l2-${i}`, level: "physical-sql" });
  }

  const batches: SeedTask[][] = [];
  for (let i = 0; i < tasks.length; i += batchSize) {
    batches.push(tasks.slice(i, i + batchSize));
  }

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
          generateBundle({ seed: task.seed, level: task.level, allowDerivedNegation: true }),
        );

        const [tsResults, souffleResults, leanResults] = await Promise.all([
          Promise.resolve(bundles.map((bundle) => evaluateBundle(bundle))),
          evaluateBatchWithSouffleAsync(bundles),
          Promise.all(bundles.map((bundle) => leanPool.evaluate(bundle))),
        ]);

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

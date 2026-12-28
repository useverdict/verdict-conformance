import type { GateOptions } from "@useverdict/conformance";
import {
  Gates,
  replaySeeds,
  assessLevel1Result,
  campaignBundle,
  crossOperationMismatch,
  shrinkBundle,
} from "@useverdict/conformance";
export {
  assessLevel1Result,
  campaignBundle,
  crossOperationMismatch,
  isBigintComparison,
  isMissingRelationRegression,
  isOuterColumnInitPlanRegression,
} from "@useverdict/conformance";
import type { SdkFilter } from "./targets.js";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";

import type { RequestResult, SemanticBundle, WorkerResponse } from "@useverdict/oracle";
import { evaluateLeanSync, LeanSpecWorker, resolveLeanSpecBinary } from "./coordinator.js";
import {
  createTarget,
  evaluateAotBatch,
  evaluateTarget,
  workspaceRoot,
  selectLevel1Targets,
} from "./targets.js";

const sdkTargets = ["go-dynamic", "sqlite-split", "postgres-1to1"] as const;
const engines = ["lean", ...sdkTargets, "go-aot-specialized", "go-aot-shared"] as const;
type Engine = (typeof engines)[number];
type Score = {
  passed: number;
  failed: number;
  elapsedMs: number;
  signatures: Record<string, number>;
  baselined: number;
};

export type Level1Options = GateOptions & {
  sdk?: SdkFilter;
  seeds: number;
  aotSeeds?: number;
  workers?: number;
  batchSize?: number;
  seedPrefix?: string;
  strict?: boolean;
};

/** Run all six Level 1 targets against the common supported language surface. */
export async function runLevel1Campaign(options: Level1Options) {
  for (const [name, value] of Object.entries({
    seeds: options.seeds,
    workers: options.workers,
    batchSize: options.batchSize,
  })) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1))
      throw new Error(`${name} must be a positive integer`);
  }
  if (
    options.aotSeeds !== undefined &&
    (!Number.isInteger(options.aotSeeds) || options.aotSeeds < 0)
  )
    throw new Error("aotSeeds must be a nonnegative integer");
  const started = performance.now();
  const count = Math.max(1, options.workers ?? Math.min(availableParallelism(), 8));
  const batchSize = options.batchSize ?? 8;
  const prefix = options.seedPrefix ?? "level1";
  const scores = Object.fromEntries(
    engines.map((engine) => [
      engine,
      { passed: 0, failed: 0, baselined: 0, elapsedMs: 0, signatures: {} },
    ]),
  ) as Record<Engine, Score>;

  const recorded = new Set<string>();
  const pendingReproducers = new Map<string, Promise<void>>();
  let fatal = false;
  let completed = 0;
  let cursor = 0;
  const aotCount = options.sdk === "ts" ? 0 : (options.aotSeeds ?? Math.min(250, options.seeds));
  const selectedTargets = selectLevel1Targets(options.sdk);
  const aotNames = options.sdk === "ts" ? [] : ["go-aot-specialized", "go-aot-shared"];
  const gates =
    options.baseline || options.manifest
      ? new Gates(
          "level1",
          "pg",
          [...selectedTargets, ...aotNames],
          options,
          !options.sdk || options.sdk === "all",
        )
      : undefined;
  const ordinary = Array.from({ length: options.seeds }, (_, i) => prefix + "-" + i);
  const aot = Array.from({ length: aotCount }, (_, i) => prefix + "-aot-" + i);
  const bundles = (
    options.replayBaseline && gates
      ? replaySeeds(gates.entries, "level1", selectedTargets, ordinary, false)
      : ordinary
  ).map((seed) => campaignBundle(seed));
  const aotBundles = (
    options.replayBaseline && gates
      ? replaySeeds(gates.entries, "level1", aotNames, aot, true)
      : aot
  ).map((seed) => campaignBundle(seed));

  async function timed<T>(engine: Engine, action: () => T | Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await action();
    } finally {
      scores[engine].elapsedMs += performance.now() - start;
    }
  }

  async function record(
    engine: Engine,
    bundle: SemanticBundle,
    expected: RequestResult[],
    response: WorkerResponse,
    lean: LeanSpecWorker,
    evaluate: (bundle: SemanticBundle) => Promise<WorkerResponse>,
  ) {
    if (gates) {
      const status = gates.evaluate(engine, bundle, response, expected);
      if (status === "baselined") scores[engine].baselined++;
      else scores[engine][status === "passed" ? "passed" : "failed"]++;
      return;
    }
    const failure = assessLevel1Result(engine, bundle, expected, response, evaluateLeanSync);
    if (!failure) {
      scores[engine].passed++;
      return;
    }
    const score = scores[engine];
    score.failed++;
    score.signatures[failure.signature] = (score.signatures[failure.signature] ?? 0) + 1;
    if (options.strict || !failure.known) fatal = true;
    const key = `${engine}-${failure.signature}`;
    const directory = resolve(
      workspaceRoot,
      "reproducers",
      engine === "sqlite-split" || engine === "postgres-1to1"
        ? failure.known && failure.signature !== "pg-missing-relation"
          ? "ts-0.3.0-alpha.0"
          : "ts-0.3.0-alpha.1"
        : engine,
    );
    const name = failure.known ? failure.signature : `${bundle.seed}-${failure.signature}`;
    const reproducerPath = resolve(directory, `${name}.json`);
    if (failure.known && existsSync(reproducerPath)) {
      recorded.add(key);
      return;
    }
    if (!failure.known || !recorded.has(key)) {
      recorded.add(key);
      console.error(`${engine} seed=${bundle.seed}: ${failure.signature}: ${failure.detail}`);
      const shrink = async () => {
        const reproduces = async (candidate: SemanticBundle) => {
          const reference = await lean.evaluate(candidate);
          const actual = await evaluate(candidate);
          const next = assessLevel1Result(engine, candidate, reference, actual, evaluateLeanSync);
          return next?.signature === failure.signature && next.known === failure.known;
        };
        const shrunk = await shrinkBundle(bundle, {
          isFailing: reproduces,
          verifyFinal: reproduces,
        });
        await mkdir(directory, { recursive: true });
        await writeFile(
          reproducerPath,
          JSON.stringify(shrunk.stats.verified ? shrunk.bundle : bundle, null, 2) + "\n",
        );
        console.error(`Reproducer ${name}: ${JSON.stringify(shrunk.stats)}`);
        if (!shrunk.stats.verified) fatal = true;
      };
      const job = shrink();
      pendingReproducers.set(key, job);
      await job;
    } else {
      await pendingReproducers.get(key);
    }
  }

  async function loop() {
    const lean = new LeanSpecWorker(resolveLeanSpecBinary());
    const targets = selectedTargets.map(createTarget);
    try {
      while (!fatal) {
        const start = cursor;
        cursor += batchSize;
        const batch = bundles.slice(start, start + batchSize);
        if (!batch.length) return;
        const leanResults = timed("lean", async () => {
          const results: RequestResult[][] = [];
          for (const bundle of batch) results.push(await lean.evaluate(bundle));
          return results;
        });
        const targetResults = selectedTargets.map((engine, i) =>
          timed(engine, async () => {
            const results: WorkerResponse[] = [];
            for (const bundle of batch) results.push(await evaluateTarget(targets[i]!, bundle));
            return results;
          }),
        );
        const [leanBatch, sdkResults] = await Promise.all([
          leanResults,
          Promise.all(targetResults),
        ]);
        for (let i = 0; i < batch.length; i++) {
          const bundle = batch[i]!;
          const expected = leanBatch[i]!;
          const mismatch = crossOperationMismatch(bundle, expected);
          if (mismatch) {
            scores.lean.failed++;
            fatal = true;
            console.error(`lean ${bundle.seed}: ${mismatch}`);
            return;
          }
          scores.lean.passed++;
          for (let t = 0; t < selectedTargets.length; t++) {
            await record(selectedTargets[t]!, bundle, expected, sdkResults[t]![i]!, lean, (b) =>
              evaluateTarget(targets[t]!, b),
            );
            if (fatal) return;
          }
          completed++;
        }
        if (completed % 100 < batch.length || completed === options.seeds)
          console.log(
            `Level 1: ${completed}/${options.seeds} seeds (${((performance.now() - started) / 1000).toFixed(1)}s)`,
          );
      }
    } finally {
      await Promise.all([lean.close(), ...targets.map((worker) => worker.close())]);
    }
  }

  await Promise.all(Array.from({ length: count }, loop));
  if (!fatal && aotBundles.length) {
    const lean = new LeanSpecWorker(resolveLeanSpecBinary());
    try {
      const start = performance.now();
      const results = await evaluateAotBatch(aotBundles);
      const elapsed = performance.now() - start;
      for (const result of results) {
        const engine = `go-aot-${result.mode}` as const;
        scores[engine].elapsedMs = elapsed;
        for (let i = 0; i < aotBundles.length; i++) {
          const bundle = aotBundles[i]!;
          const expected = await lean.evaluate(bundle);
          await record(
            engine,
            bundle,
            expected,
            result.responses[i]!,
            lean,
            async (b) =>
              (await evaluateAotBatch([b])).find((r) => r.mode === result.mode)!.responses[0]!,
          );
          if (fatal) break;
        }
        if (fatal) break;
      }
    } finally {
      await lean.close();
    }
  }
  const issues = gates?.finish().issues ?? [];
  return {
    requested: bundles.length,
    completed,
    aotRequested: aotBundles.length,
    scores,
    elapsedMs: performance.now() - started,
    fatal: fatal || issues.length > 0,
    ...(issues.length ? { issues } : {}),
  };
}

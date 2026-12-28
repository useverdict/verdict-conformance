import type { GateOptions } from "@useverdict/conformance";
import {
  Gates,
  replaySeeds,
  recordPassingResult,
  assessLevel2Result,
  campaignLevel2Bundle,
  crossOperationMismatch,
  shrinkBundle,
} from "@useverdict/conformance";
export { assessLevel2Result, campaignLevel2Bundle } from "@useverdict/conformance";
import type {
  Score as CampaignScore,
  TargetRequestResult,
  TargetWorkerResponse,
} from "@useverdict/conformance";
import type { SdkFilter } from "./targets.js";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import type { RequestResult, SemanticBundle } from "@useverdict/oracle";

import { evaluateLeanSync, LeanSpecWorker, resolveLeanSpecBinary } from "./coordinator.js";
import {
  createLevel2Target,
  evaluateAotBatch,
  evaluateTarget,
  workspaceRoot,
  selectLevel2Targets,
} from "./targets.js";

const PG_SDK_ENGINES = ["go-pgx", "go-stdsql", "go-sqlgen-inline", "postgres-mapped"] as const;
const SQLITE_SDK_ENGINES = ["sqlite-mapped"] as const;
const AOT_ENGINES = ["go-aot-specialized", "go-aot-shared"] as const;
const ENGINES = ["lean", ...PG_SDK_ENGINES, ...SQLITE_SDK_ENGINES, ...AOT_ENGINES] as const;

/** SDK subprocess targets (Level 2) driven over persistent NDJSON stdio workers. */
export type Level2SdkEngine = (typeof PG_SDK_ENGINES)[number] | (typeof SQLITE_SDK_ENGINES)[number];
/** SDK engines: SDK subprocess targets plus the two batched AOT modes. */
export type NonTriadEngine = Level2SdkEngine | (typeof AOT_ENGINES)[number];

/** Engine names of the Level 2 campaign; PG and SQLite SDK targets are dialect-scoped. */
export type Level2Engine = (typeof ENGINES)[number];

type Score = CampaignScore & { elapsedMs: number; skipReasons: Record<string, number> };

export type Level2Options = GateOptions & {
  sdk?: SdkFilter;
  /** PostgreSQL Level 2 seeds (`core-mapped-pg`), default 5,000. */
  pgSeeds?: number;
  /** SQLite Level 2 seeds (`core-mapped-sqlite`), default 1,000. */
  sqliteSeeds?: number;
  /** Batched Go AOT Level 2 seeds (specialized + shared, pgx + stdsql), default 250. */
  aotSeeds?: number;
  workers?: number;
  batchSize?: number;
  seedPrefix?: string;
  /** Treat the modeled upstream SDK regressions as fatal. */
  strict?: boolean;
};

export type Level2CampaignSummary = {
  pgRequested: number;
  sqliteRequested: number;
  aotRequested: number;
  completed: number;
  scores: Record<Level2Engine, Score>;
  elapsedMs: number;
  fatal: boolean;
};

/** Directory (under `reproducers/`) that owns the canonical fixture for each engine. */
const REPRODUCER_DIRECTORY: Record<NonTriadEngine, string> = {
  "go-pgx": "go-0.3.0-alpha.10",
  "go-stdsql": "go-0.3.0-alpha.10",
  "go-sqlgen-inline": "go-0.3.0-alpha.10",
  "postgres-mapped": "ts-0.3.0-alpha.0",
  "sqlite-mapped": "ts-0.3.0-alpha.0",
  "go-aot-specialized": "go-0.3.0-alpha.10",
  "go-aot-shared": "go-0.3.0-alpha.10",
};

type Level2Task = { dialect: "pg" | "sqlite"; seed: string };

/** Only `sqlite-mapped` runs the SQLite dialect bundles; every other SDK runs PostgreSQL. */
const DIALECT_BY_ENGINE: Record<NonTriadEngine, "pg" | "sqlite"> = {
  "go-pgx": "pg",
  "go-stdsql": "pg",
  "go-sqlgen-inline": "pg",
  "postgres-mapped": "pg",
  "sqlite-mapped": "sqlite",
  "go-aot-specialized": "pg",
  "go-aot-shared": "pg",
};

/**
 * Run the Level 2 physical-SQL certification campaign against Lean for every
 * released SDK target over PostgreSQL and SQLite Level 2 seeds, then the batched Go AOT
 * targets over both `pgx` and `stdsql` drivers.
 *
 * A Lean cross-operation parity mismatch is fatal; any unrecognized `verdict-go` or `@useverdict/*` discrepancy is fatal and
 * gets delta-shrunk and Lean-verified into `reproducers/`; modeled regressions are fatal
 * under `--strict`. Documented capability skips (`UNSUPPORTED_BUNDLE`, `UNSUPPORTED_CAPABILITY`
 * on `sqlgen` policies) are counted, never silently passed.
 */
export async function runLevel2Campaign(options: Level2Options): Promise<Level2CampaignSummary> {
  const pgSeeds = options.pgSeeds ?? 5000;
  const sqliteSeeds = options.sdk === "go" ? 0 : (options.sqliteSeeds ?? 1000);
  const aotSeeds = options.sdk === "ts" ? 0 : (options.aotSeeds ?? 250);
  for (const [name, value] of Object.entries({ pgSeeds, sqliteSeeds, aotSeeds })) {
    if (!Number.isInteger(value) || value < 0)
      throw new Error(`${name} must be a nonnegative integer`);
  }
  const started = performance.now();
  const workerCount = Math.max(1, options.workers ?? Math.min(availableParallelism(), 4));
  const batchSize = Math.max(1, options.batchSize ?? 8);
  const prefix = options.seedPrefix ?? "level2";
  const scores = Object.fromEntries(
    ENGINES.map((engine) => [
      engine,
      {
        passed: 0,
        failed: 0,
        skipped: 0,
        partial: 0,
        verifiedInlineOperations: 0,
        unsupportedOperations: 0,
        unsupportedReasons: {},
        elapsedMs: 0,
        signatures: {},
        skipReasons: {},
      },
    ]),
  ) as Record<Level2Engine, Score>;
  const tasks: Level2Task[] = [
    ...Array.from({ length: pgSeeds }, (_, i) => ({
      dialect: "pg" as const,
      seed: `${prefix}-pg-${i}`,
    })),
    ...Array.from({ length: sqliteSeeds }, (_, i) => ({
      dialect: "sqlite" as const,
      seed: `${prefix}-sqlite-${i}`,
    })),
  ];
  const sdkEngines: Level2SdkEngine[] = selectLevel2Targets(options.sdk);
  const gates = new Map<"pg" | "sqlite", Gates>();
  const aotNames =
    options.sdk === "ts" ? [] : AOT_ENGINES.flatMap((name) => [name + "-pgx", name + "-stdsql"]);
  if (options.baseline || options.manifest)
    for (const dialect of ["pg", "sqlite"] as const) {
      const names = sdkEngines.filter((engine) => DIALECT_BY_ENGINE[engine] === dialect);
      const suite = "level2-" + dialect;
      const gate = new Gates(
        suite,
        dialect,
        [...names, ...(dialect === "pg" ? aotNames : [])],
        options,
        !options.sdk || options.sdk === "all",
      );
      gates.set(dialect, gate);
      if (!options.replayBaseline) continue;
      const existing = tasks.filter((t) => t.dialect === dialect).map((t) => t.seed);
      for (const seed of replaySeeds(gate.entries, suite, names, existing, false).slice(
        existing.length,
      ))
        tasks.push({ seed, dialect });
    }
  const aot = Array.from({ length: aotSeeds }, (_, i) => prefix + "-aot-" + i);
  const aotIds = options.replayBaseline
    ? replaySeeds(gates.get("pg")?.entries ?? [], "level2-pg", aotNames, aot, true)
    : aot;
  const recorded = new Set<string>();
  const pendingReproducers = new Map<string, Promise<void>>();
  let fatal = false;
  let completed = 0;
  let cursor = 0;

  async function timed<T>(engine: Level2Engine, action: () => T | Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await action();
    } finally {
      scores[engine].elapsedMs += performance.now() - start;
    }
  }

  /**
   * Record one SDK response: pass, capability skip, or failure. Known-signature fixtures are
   * shrunk, Lean-verified, and saved once (existing files are never overwritten so repeated
   * local and CI runs leave `git status -s` clean); unknown failures are always fatal.
   */
  async function record(
    engine: NonTriadEngine,
    bundle: SemanticBundle,
    expected: RequestResult[],
    response: TargetWorkerResponse,
    lean: LeanSpecWorker,
    evaluate: (bundle: SemanticBundle) => Promise<TargetWorkerResponse>,
    target: string = engine,
  ) {
    const gate = gates.get(DIALECT_BY_ENGINE[engine]);
    if (gate) {
      const status = gate.evaluate(target, bundle, response, expected);
      if (status === "partial" || status === "passed")
        recordPassingResult(scores[engine], engine, bundle, response);
      else if (status === "baselined") scores[engine].skipped++;
      else scores[engine][status]++;
      return;
    }
    if (!response.ok) {
      const { code, message } = response.error;
      const capabilitySkip =
        (engine === "postgres-mapped" || engine === "sqlite-mapped") &&
        code === "UNSUPPORTED_BUNDLE";
      const sqlgenSkip =
        engine === "go-sqlgen-inline" &&
        code === "UNSUPPORTED_CAPABILITY" &&
        message.startsWith("sqlgen ");
      if (capabilitySkip || sqlgenSkip) {
        scores[engine].skipped++;
        const reason = message.split("\n")[0]!.slice(0, 160);
        const key = `${code}: ${reason}`;
        scores[engine].skipReasons[key] = (scores[engine].skipReasons[key] ?? 0) + 1;
        return;
      }
    }
    const failure = assessLevel2Result(engine, bundle, expected, response, evaluateLeanSync);
    if (!failure) {
      recordPassingResult(scores[engine], engine, bundle, response);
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
      failure.signature === "pg-missing-relation"
        ? "ts-0.3.0-alpha.1"
        : REPRODUCER_DIRECTORY[engine],
    );
    const name = failure.known ? failure.signature : `${bundle.seed}-${failure.signature}`;
    const reproducerPath = resolve(directory, `${name}.json`);
    if (failure.known && existsSync(reproducerPath)) {
      recorded.add(key);
      return;
    }
    if (!failure.known || !recorded.has(key)) {
      recorded.add(key);
      console.error(
        `${engine} seed=${bundle.seed}: ${failure.signature}: ${failure.detail.slice(0, 400)}`,
      );
      const reproduces = async (candidate: SemanticBundle) => {
        const actual = await evaluate(candidate);
        const next = assessLevel2Result(
          engine,
          candidate,
          await lean.evaluate(candidate),
          actual,
          evaluateLeanSync,
        );
        return next?.signature === failure.signature && next.known === failure.known;
      };
      const job = (async () => {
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
      })();
      pendingReproducers.set(key, job);
      await job;
    } else {
      await pendingReproducers.get(key);
    }
  }

  async function loop(): Promise<void> {
    const lean = new LeanSpecWorker(resolveLeanSpecBinary());
    const targets = new Map<Level2SdkEngine, LeanSpecWorker<TargetRequestResult>>();
    try {
      for (const engine of sdkEngines) {
        targets.set(engine, createLevel2Target(engine));
      }
      while (!fatal) {
        const start = cursor;
        cursor += batchSize;
        if (start >= tasks.length) return;
        const batchTasks = tasks.slice(start, start + batchSize);
        const bundles = batchTasks.map((task) => campaignLevel2Bundle(task.seed, task.dialect));

        const leanResults = await timed("lean", async () => {
          const results: RequestResult[][] = [];
          for (const bundle of bundles) results.push(await lean.evaluate(bundle));
          return results;
        });
        for (const [i, bundle] of bundles.entries()) {
          const mismatch = crossOperationMismatch(bundle, leanResults[i]!);
          if (mismatch) {
            scores.lean.failed++;
            fatal = true;
            console.error(mismatch);
            return;
          }
          scores.lean.passed++;
        }
        // SDK targets: each dialect-appropriate worker evaluates the batch sequentially,
        // all workers in parallel.
        const responses = await Promise.all(
          sdkEngines.map(async (engine) => {
            const worker = targets.get(engine)!;
            const perBundle = new Map<number, TargetWorkerResponse>();
            for (const [i, task] of batchTasks.entries()) {
              if (DIALECT_BY_ENGINE[engine] !== task.dialect) continue;
              perBundle.set(i, await timed(engine, () => evaluateTarget(worker, bundles[i]!)));
            }
            return perBundle;
          }),
        );
        for (let s = 0; s < sdkEngines.length; s++) {
          const engine = sdkEngines[s]!;
          const worker = targets.get(engine)!;
          for (const [i, task] of batchTasks.entries()) {
            if (DIALECT_BY_ENGINE[engine] !== task.dialect) continue;
            await record(
              engine,
              bundles[i]!,
              leanResults[i]!,
              responses[s]!.get(i)!,
              lean,
              (bundle) => evaluateTarget(worker, bundle),
            );
            if (fatal) return;
          }
        }
        completed += bundles.length;
        if (completed % 400 < batchSize) {
          console.log(
            `Level 2: ${completed}/${tasks.length} seeds (${((performance.now() - started) / 1000).toFixed(1)}s)`,
          );
        }
      }
    } finally {
      await Promise.all([lean.close(), ...[...targets.values()].map((worker) => worker.close())]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(workerCount, Math.ceil(tasks.length / batchSize)) }, () =>
      loop(),
    ),
  );

  // Batched Go AOT Level 2 seeds across specialized/shared and both pgx and stdsql drivers.
  if (!fatal && aotIds.length > 0) {
    const lean = new LeanSpecWorker(resolveLeanSpecBinary());
    try {
      const aotBundles = aotIds.map((seed) => campaignLevel2Bundle(seed, "pg"));
      const expected = [] as RequestResult[][];
      for (const bundle of aotBundles) {
        expected.push(await timed("lean", () => lean.evaluate(bundle)));
      }
      for (const driver of ["pgx", "stdsql"] as const) {
        const driverStart = performance.now();
        const results = await evaluateAotBatch(aotBundles, driver);
        const driverElapsed = performance.now() - driverStart;
        let driverFatal = false;
        for (const result of results) {
          const engine: NonTriadEngine = `go-aot-${result.mode}`;
          scores[engine].elapsedMs += driverElapsed;
          for (let i = 0; i < aotBundles.length; i++) {
            await record(
              engine,
              aotBundles[i]!,
              expected[i]!,
              result.responses[i]!,
              lean,
              async (bundle) => {
                const single = await evaluateAotBatch([bundle], driver);
                return single.find((r) => r.mode === result.mode)!.responses[0]!;
              },
              engine + "-" + driver,
            );
            if (fatal) {
              driverFatal = true;
              break;
            }
          }
          if (driverFatal) break;
        }
        if (driverFatal) break;
      }
    } finally {
      await lean.close();
    }
  }

  const issues = [...gates.values()].flatMap((g) => g.finish().issues);
  return {
    pgRequested: tasks.filter((t) => t.dialect === "pg").length,
    sqliteRequested: tasks.filter((t) => t.dialect === "sqlite").length,
    aotRequested: aotIds.length,
    completed,
    scores,
    elapsedMs: performance.now() - started,
    fatal: fatal || issues.length > 0,
    ...(issues.length ? { issues } : {}),
  };
}

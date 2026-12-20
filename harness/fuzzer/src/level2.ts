import type { SdkFilter } from "./targets.js";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import type { RequestResult, SemanticBundle } from "@useverdict/oracle";
import type { TargetRequestResult, TargetWorkerResponse } from "./coordinator.js";
import { diffRequestResults, LeanSpecWorker, resolveLeanSpecBinary } from "./coordinator.js";
import { generateBundle } from "./generator.js";
import {
  crossOperationMismatch,
  isBigintComparison,
  isMissingRelationRegression,
  isOuterColumnInitPlanRegression,
} from "./level1.js";
import { shrinkBundle } from "./shrinker.js";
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
/** Non-Triad engines: SDK subprocess targets plus the two batched AOT modes. */
export type NonTriadEngine = Level2SdkEngine | (typeof AOT_ENGINES)[number];

/** Engine names of the Level 2 campaign; PG and SQLite SDK targets are dialect-scoped. */
export type Level2Engine = (typeof ENGINES)[number];

type Score = {
  passed: number;
  failed: number;
  skipped: number;
  partial: number;
  verifiedInlineOperations: number;
  unsupportedOperations: number;
  unsupportedReasons: Record<string, number>;
  elapsedMs: number;
  signatures: Record<string, number>;
  skipReasons: Record<string, number>;
};

export type Level2Options = {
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

type Level2Failure = { signature: string; detail: string; known: boolean };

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
 * Build one SDK Level 2 campaign bundle: PostgreSQL or SQLite mapped physical tables
 * (including mapped `timestamptz:s`/`timestamptz:ms` on logical `int` for PG seeds) with
 * cross-operation `authorize` parity checks appended per filter candidate.
 */
export function campaignLevel2Bundle(seed: string, dialect: "pg" | "sqlite"): SemanticBundle {
  const bundle = generateBundle({
    seed,
    level: "physical-sql",
    dialect,
    mappedTimestamptzInt: true,
  });
  for (const request of bundle.requests) {
    const filter = request.operations.find((op) => op.kind === "filter");
    if (!filter || filter.kind !== "filter") throw new Error(`Missing filter operation in ${seed}`);
    const seen = new Set<string>();
    let parity = 0;
    for (const resource of filter.candidates) {
      const key = JSON.stringify(resource);
      if (seen.has(key)) continue;
      seen.add(key);
      request.operations.push({
        id: `parity_auth_${parity++}`,
        kind: "authorize",
        actor: filter.actor,
        action: filter.action,
        resource,
      });
    }
  }
  return bundle;
}

/**
 * Classify a Level 2 SDK discrepancy against Lean 4. Returns null when the engine agrees.
 *
 * Zero bug masking: only the tightly modeled, documented upstream regressions are `known`;
 * every other difference (including every `verdict-go` difference) stays unknown and fatal.
 */
export function assessLevel2Result(
  engine: NonTriadEngine,
  bundle: SemanticBundle,
  expected: RequestResult[],
  response: TargetWorkerResponse,
): Level2Failure | null {
  if (!response.ok) return classifyLevel2Error(engine, bundle, response.error);
  const allowUnsupported = engine === "go-sqlgen-inline";
  const detail = diffRequestResults("lean", expected, engine, response.requests, allowUnsupported);
  const intra = crossOperationMismatch(bundle, response.requests, allowUnsupported);
  if (allowUnsupported) {
    for (const [r, request] of response.requests.entries()) {
      for (const [o, output] of request.operations.entries()) {
        if (output.result.kind !== "unsupported") continue;
        const op = bundle.requests[r]?.operations[o];
        const reason = output.result.reason;
        if (
          !(
            reason === "context-relation" &&
            (op?.kind === "sql.exists" || op?.kind === "sql.enumerate")
          ) &&
          !(reason === "mixed-storage-authorized-ids" && op?.kind === "sql.enumerate")
        ) {
          return {
            signature: "unexpected-unsupported-operation",
            detail: `${request.id}/${output.id}: ${reason}`,
            known: false,
          };
        }
      }
    }
  }
  if (!detail && !intra) return null;
  if (
    engine === "postgres-mapped" &&
    detail &&
    isOuterColumnInitPlanRegression(bundle, expected, response.requests)
  ) {
    return { signature: "pg-outer-column-initplan", detail, known: true };
  }
  if (engine === "sqlite-mapped" && isBigintComparison(bundle, expected, response.requests)) {
    return {
      signature: "sqlite-bigint-global",
      detail: detail ?? intra!,
      known: true,
    };
  }
  return { signature: "result-mismatch", detail: detail ?? intra!, known: false };
}

function classifyLevel2Error(
  engine: NonTriadEngine,
  bundle: SemanticBundle,
  error: { code: string; message: string },
): Level2Failure {
  const { code, message } = error;
  if (engine === "postgres-mapped") {
    if (
      /sql\.exists.*clause-scope|sql\.exists.*Clause goal must use the clause scope/s.test(message)
    ) {
      return { signature: "pg-clause-scope", detail: message, known: true };
    }
    if (
      /(?:authorize|enumerate|filter|query|sql\.exists|sql\.enumerate).*\[(?:08P01|sql-query-failed)\].*bind message supplies .* parameters.*requires/s.test(
        message,
      )
    ) {
      return { signature: "pg-parameter-count", detail: message, known: false };
    }
    if (isMissingRelationRegression(bundle, code, message))
      return { signature: "pg-missing-relation", detail: message, known: true };
    return {
      signature: code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
      detail: message,
      known: false,
    };
  }
  if (engine === "sqlite-mapped") {
    if (message.includes("unsupported-subquery-comparison")) {
      return { signature: "sqlite-subquery-comparison", detail: message, known: true };
    }
    return {
      signature: code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
      detail: message,
      known: false,
    };
  }
  if (code === "UNSUPPORTED_CAPABILITY") {
    if (engine === "go-sqlgen-inline" && message.startsWith("sqlgen ")) {
      // sqlgen template expansion boundary (e.g. policies reaching @context predicates);
      // counted as a clean skip by the caller, never a silent pass.
      return { signature: "sqlgen-unsupported-capability", detail: message, known: false };
    }
    return { signature: "go-unsupported-capability", detail: message, known: false };
  }
  if (
    engine === "go-sqlgen-inline" &&
    message.includes("operator does not exist: text = uuid") &&
    isEmptyAllowUuidEnumerate(bundle)
  ) {
    return { signature: "sqlgen-empty-allow-uuid", detail: message, known: false };
  }
  return {
    signature: code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
    detail: message,
    known: false,
  };
}

/**
 * Structural guard for the known `verdict-go@v0.3.0-alpha.10` `sqlgen-empty-allow-uuid`
 * regression: an `sql.enumerate` over an entity whose every mapped column is a single
 * `uuid` storage while the operation's action has zero matching `allow` rules, so
 * `verdict.authorized_ids` expands to `SELECT NULL::text AS "value" WHERE FALSE` and the
 * join fails with PG 42883 `operator does not exist: text = uuid`.
 */
function isEmptyAllowUuidEnumerate(bundle: SemanticBundle): boolean {
  const allowActions = new Set<string>();
  for (const rule of bundle.rules.allows) {
    const actionTerm = rule.head.terms[1];
    if (!actionTerm || actionTerm.kind !== "const" || actionTerm.value.kind !== "string") {
      // A non-constant action term (variable or global) can match any action.
      return false;
    }
    allowActions.add(actionTerm.value.value);
  }
  const sqlTypesByColumn = new Map<string, string>();
  for (const table of bundle.physicalTables) {
    for (const col of table.columns)
      sqlTypesByColumn.set(`${table.tableName}.${col.name}`, col.sqlType);
  }
  for (const request of bundle.requests) {
    for (const op of request.operations) {
      if (op.kind !== "sql.enumerate") continue;
      if (allowActions.has(op.action)) continue;
      const resourceType = op.resourceType;
      if (!bundle.declarations.entities.includes(resourceType)) continue;
      const storageTypes = new Set<string>();
      for (const mapping of bundle.declarations.tables) {
        for (const col of mapping.columns) {
          if (col.termType !== resourceType) continue;
          storageTypes.add(sqlTypesByColumn.get(`${mapping.tableName}.${col.column}`) ?? "text");
        }
      }
      if (storageTypes.size === 1 && storageTypes.has("uuid")) return true;
    }
  }
  return false;
}

/**
 * Run the full Level 2 physical-SQL certification campaign: the Oracle Triad plus every
 * released SDK target over PostgreSQL and SQLite Level 2 seeds, then the batched Go AOT
 * targets over both `pgx` and `stdsql` drivers.
 *
 * Fail-fast rules: any Oracle Triad mismatch is immediately fatal and skips the SDK targets
 * for the batch; any unrecognized `verdict-go` or `@useverdict/*` discrepancy is fatal and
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
  ) {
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
    const failure = assessLevel2Result(engine, bundle, expected, response);
    if (!failure) {
      const score = scores[engine];
      let unsupported = 0;
      if (engine === "go-sqlgen-inline" && response.ok) {
        for (const [r, request] of response.requests.entries()) {
          for (const [o, output] of request.operations.entries()) {
            if (output.result.kind === "unsupported") {
              unsupported++;
              const reason = output.result.reason;
              score.unsupportedReasons[reason] = (score.unsupportedReasons[reason] ?? 0) + 1;
            } else if (bundle.requests[r]!.operations[o]!.kind.startsWith("sql.")) {
              score.verifiedInlineOperations++;
            }
          }
        }
      }
      score.unsupportedOperations += unsupported;
      if (unsupported) score.partial++;
      else score.passed++;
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
        const next = assessLevel2Result(engine, candidate, await lean.evaluate(candidate), actual);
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
        for (let i = 0; i < bundles.length; i++) {
          const bundle = bundles[i]!;
          const expected = leanResults[i]!;
          const leanIntra = crossOperationMismatch(bundle, expected);
          if (leanIntra) {
            scores["lean"].failed++;
            fatal = true;
            console.error(`lean seed=${bundle.seed}: ${leanIntra}`);
            return;
          }
          scores["lean"].passed++;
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
  if (!fatal && aotSeeds > 0) {
    const lean = new LeanSpecWorker(resolveLeanSpecBinary());
    try {
      const aotBundles = Array.from({ length: aotSeeds }, (_, i) =>
        campaignLevel2Bundle(`${prefix}-aot-${i}`, "pg"),
      );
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

  return {
    pgRequested: pgSeeds,
    sqliteRequested: sqliteSeeds,
    aotRequested: aotSeeds,
    completed,
    scores,
    elapsedMs: performance.now() - started,
    fatal,
  };
}

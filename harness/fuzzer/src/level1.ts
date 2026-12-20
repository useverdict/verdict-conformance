import type { SdkFilter } from "./targets.js";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { compareGroundValues, evaluateBundle } from "@useverdict/oracle";
import type {
  ConditionAst,
  GroundValue,
  RequestResult,
  RuleTerm,
  SemanticBundle,
  WorkerResponse,
} from "@useverdict/oracle";
import { evaluateBatchWithSouffleAsync } from "verdict-conformance-souffle";
import { diffRequestResults, LeanSpecWorker, resolveLeanSpecBinary } from "./coordinator.js";
import { generateBundle } from "./generator.js";
import { shrinkBundle } from "./shrinker.js";
import {
  createTarget,
  evaluateAotBatch,
  evaluateTarget,
  workspaceRoot,
  selectLevel1Targets,
} from "./targets.js";

const sdkTargets = ["go-dynamic", "sqlite-split", "postgres-1to1"] as const;
const engines = [
  "lean",
  "oracle",
  "souffle",
  ...sdkTargets,
  "go-aot-specialized",
  "go-aot-shared",
] as const;
type Engine = (typeof engines)[number];
type Score = {
  passed: number;
  failed: number;
  elapsedMs: number;
  signatures: Record<string, number>;
};
type Failure = { signature: string; detail: string; known: boolean };

export type Level1Options = {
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
    engines.map((engine) => [engine, { passed: 0, failed: 0, elapsedMs: 0, signatures: {} }]),
  ) as Record<Engine, Score>;
  const bundles = Array.from({ length: options.seeds }, (_, i) => campaignBundle(`${prefix}-${i}`));
  const recorded = new Set<string>();
  const pendingReproducers = new Map<string, Promise<void>>();
  let fatal = false;
  let completed = 0;
  let cursor = 0;
  const aotCount = options.sdk === "ts" ? 0 : (options.aotSeeds ?? Math.min(250, options.seeds));
  const selectedTargets = selectLevel1Targets(options.sdk);
  const aotBundles = Array.from({ length: aotCount }, (_, i) =>
    campaignBundle(`${prefix}-aot-${i}`),
  );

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
    const failure = assessLevel1Result(engine, bundle, expected, response);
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
          const reference = evaluateBundle(candidate);
          const actual = await evaluate(candidate);
          const next = assessLevel1Result(engine, candidate, reference, actual);
          return next?.signature === failure.signature && next.known === failure.known;
        };
        const shrunk = await shrinkBundle(bundle, {
          isFailing: reproduces,
          verifyFinal: async (candidate) => {
            const expected = evaluateBundle(candidate);
            return (
              diffRequestResults("lean", await lean.evaluate(candidate), "oracle", expected) ===
                null && (await reproduces(candidate))
            );
          },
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
        const oracle = await timed("oracle", () => batch.map(evaluateBundle));
        const souffle = timed("souffle", () => evaluateBatchWithSouffleAsync(batch));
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
        const [leanBatch, souffleBatch, sdkResults] = await Promise.all([
          leanResults,
          souffle,
          Promise.all(targetResults),
        ]);
        for (let i = 0; i < batch.length; i++) {
          const bundle = batch[i]!;
          const expected = leanBatch[i]!;
          for (const [engine, actual] of [
            ["lean", expected],
            ["oracle", oracle[i]!],
            ["souffle", souffleBatch[i]!],
          ] as const) {
            const failure = assessLevel1Result(engine, bundle, expected, {
              id: bundle.seed,
              ok: true,
              requests: actual,
            });
            if (failure) {
              scores[engine].failed++;
              fatal = true;
              console.error(`${engine} ${bundle.seed}: ${failure.detail}`);
            } else scores[engine].passed++;
          }
          if (fatal) return;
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
  return {
    requested: options.seeds,
    completed,
    aotRequested: aotCount,
    scores,
    elapsedMs: performance.now() - started,
    fatal,
  };
}

/** Build coordinated authorization operations without dropping the random query workload. */
export function campaignBundle(seed: string, mutual = false): SemanticBundle {
  const bundle = generateBundle({
    seed,
    level: "deductive",
    allowTimestamptz: false,
    allowNullaryPredicates: false,
    allowMutualRecursion: mutual,
  });
  for (const request of bundle.requests) {
    const filter = request.operations.find((op) => op.kind === "filter")!;
    if (filter.kind !== "filter") throw new Error("Missing filter operation");
    for (const [i, resource] of unique(filter.candidates).entries()) {
      request.operations.push({
        id: `parity_auth_${i}`,
        kind: "authorize",
        actor: filter.actor,
        action: filter.action,
        resource,
      });
    }
  }
  return bundle;
}

function unique(values: GroundValue[]): GroundValue[] {
  return [...values]
    .sort(compareGroundValues)
    .filter((v, i, sorted) => i === 0 || compareGroundValues(v, sorted[i - 1]!) !== 0);
}

/** Assert authorization decisions over the candidate domain and exact filter sequence. */
export function crossOperationMismatch(
  bundle: SemanticBundle,
  results: RequestResult[],
): string | null {
  for (const [r, request] of bundle.requests.entries()) {
    const returned = results[r];
    if (!returned || returned.id !== request.id) return `Missing request ${request.id}`;
    const operations = new Map(returned.operations.map((op) => [op.id, op.result]));
    const filter = request.operations.find((op) => op.kind === "filter");
    if (!filter || filter.kind !== "filter") continue;
    const domain = unique(filter.candidates);
    const checks = domain.map((resource) =>
      request.operations.find(
        (op) =>
          op.kind === "authorize" &&
          isDeepStrictEqual(op.actor, filter.actor) &&
          op.action === filter.action &&
          isDeepStrictEqual(op.resource, resource),
      ),
    );
    if (checks.some((op) => !op)) continue; // Shrunk bundles may intentionally omit comparison partners.
    const allowed = domain.filter((_, i) =>
      isDeepStrictEqual(operations.get(checks[i]!.id), { kind: "boolean", value: true }),
    );
    const contains = (values: GroundValue[], value: GroundValue) =>
      values.some((v) => compareGroundValues(v, value) === 0);
    for (const op of request.operations) {
      if (
        op.kind === "query" ||
        op.kind === "authorize" ||
        op.action !== filter.action ||
        !isDeepStrictEqual(op.actor, filter.actor)
      )
        continue;
      const actual = operations.get(op.id);
      const typed = (v: GroundValue) =>
        v.kind === "identity" &&
        v.entityType ===
          (op.kind === "enumerate" || op.kind === "sql.enumerate" ? op.resourceType : undefined);
      const expected =
        op.kind === "filter"
          ? op.candidates.filter((v) => contains(allowed, v))
          : op.kind === "enumerate"
            ? allowed.filter(typed)
            : op.kind === "sql.enumerate"
              ? allowed.filter((v) => typed(v) && contains(op.candidateDomain, v))
              : allowed.filter((v) => contains(op.candidateDomain, v));
      const values =
        actual?.kind === "values" && op.kind === "enumerate"
          ? actual.values.filter((v) => contains(domain, v))
          : actual?.kind === "values"
            ? actual.values
            : undefined;
      if (!isDeepStrictEqual(expected, values))
        return `${request.id}/${op.id} disagrees with authorize (${JSON.stringify(expected)} vs ${JSON.stringify(values)})`;
    }
  }
  return null;
}

/** Classify only modeled released regressions; other differences remain fatal. */
export function assessLevel1Result(
  engine: Engine,
  bundle: SemanticBundle,
  expected: RequestResult[],
  response: WorkerResponse,
): Failure | null {
  if (!response.ok) {
    const { code, message } = response.error;
    if (
      engine === "postgres-1to1" &&
      /sql\.exists.*clause-scope|sql\.exists.*Clause goal must use the clause scope/s.test(message)
    )
      return { signature: "pg-clause-scope", detail: message, known: true };
    if (
      engine === "postgres-1to1" &&
      /(?:authorize|enumerate|filter|query|sql\.exists|sql\.enumerate).*\[(?:08P01|sql-query-failed)\].*bind message supplies .* parameters.*requires/s.test(
        message,
      )
    )
      return { signature: "pg-parameter-count", detail: message, known: false };
    if (engine === "postgres-1to1" && isMissingRelationRegression(bundle, code, message))
      return { signature: "pg-missing-relation", detail: message, known: true };
    return {
      signature: code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
      detail: message,
      known: false,
    };
  }
  const detail = diffRequestResults("lean", expected, engine, response.requests);
  const intra = crossOperationMismatch(bundle, response.requests);
  if (!detail && !intra) return null;
  if (
    detail &&
    engine === "postgres-1to1" &&
    isOuterColumnInitPlanRegression(bundle, expected, response.requests)
  )
    return { signature: "pg-outer-column-initplan", detail, known: true };
  if (
    detail &&
    engine === "sqlite-split" &&
    isBigintComparison(bundle, expected, response.requests)
  )
    return { signature: "sqlite-bigint-global", detail, known: true };
  return { signature: "result-mismatch", detail: detail ?? intra!, known: false };
}

/** Match missing fact or runtime relations referenced by deny-only PostgreSQL enumeration plans. */
export function isMissingRelationRegression(
  bundle: SemanticBundle,
  code: string,
  message: string,
): boolean {
  if (code !== "EVALUATION_ERROR") return false;
  const match =
    /^([^/]+)\/([^ ]+) enumerate \[invalid-plan\]: EngineError: Missing relation (?:normalized:)?\["([^"]+)",(\d+)\]\.$/.exec(
      message,
    );
  if (!match) return false;
  const [, requestId, operationId, predicate, arity] = match;
  const operation = bundle.requests
    .find((request) => request.id === requestId)
    ?.operations.find((op) => op.id === operationId);
  if (operation?.kind !== "enumerate") return false;
  const global =
    arity === "1" && predicate?.startsWith("verdict_runtime_")
      ? predicate.slice("verdict_runtime_".length)
      : undefined;
  if (global) {
    if (!bundle.declarations.globals.some((decl) => decl.name === global)) return false;
  } else if (
    !bundle.declarations.predicates.some(
      (decl) =>
        decl.kind === "fact" && decl.name === predicate && decl.argTypes.length === Number(arity),
    )
  )
    return false;
  const matchesAction = (rule: SemanticBundle["rules"]["allows"][number]) => {
    const action = rule.head.terms[1];
    return (
      action?.kind !== "const" ||
      action.value.kind !== "string" ||
      action.value.value === operation.action
    );
  };
  if (bundle.rules.allows.some(matchesAction)) return false;
  const visited = new Set<string>();
  let references = 0;
  let hasAlternatives = false;
  const visitTerm = (term: RuleTerm) => {
    if (global && term.kind === "global" && term.name === global) references++;
  };
  const visit = (condition: ConditionAst | undefined): void => {
    if (!condition) return;
    if (condition.kind === "and" || condition.kind === "or") {
      if (condition.kind === "or" && condition.items.length > 1) hasAlternatives = true;
      condition.items.forEach(visit);
    } else if (condition.kind === "cmp") {
      visitTerm(condition.left);
      visitTerm(condition.right);
    } else if (condition.kind === "atom" || condition.kind === "not") {
      condition.terms.forEach(visitTerm);
      if (condition.predicate === predicate && condition.terms.length === Number(arity))
        references++;
      if (visited.has(condition.predicate)) return;
      visited.add(condition.predicate);
      const rules = bundle.rules.helpers.filter(
        (rule) => rule.head.predicate === condition.predicate,
      );
      if (rules.length > 1) hasAlternatives = true;
      for (const rule of rules) visit(rule.body);
    }
  };
  const denies = bundle.rules.denies.filter(matchesAction);
  if (denies.length > 1) hasAlternatives = true;
  for (const rule of denies) visit(rule.body);
  return references > 0 && hasAlternatives;
}

/**
 * Detect the correlated `sql.exists` PostgreSQL InitPlan caching regression on any engine
 * (shared by the Level 1 and Level 2 campaigns): stale outer-column results cached from the
 * first candidate row.
 */
export function isOuterColumnInitPlanRegression(
  bundle: SemanticBundle,
  expected: RequestResult[],
  actual: RequestResult[],
): boolean {
  if (expected.length !== actual.length) return false;
  let sawExistsMismatch = false;
  for (let r = 0; r < expected.length; r++) {
    const expReq = expected[r]!;
    const actReq = actual[r];
    if (!actReq || expReq.id !== actReq.id || expReq.operations.length !== actReq.operations.length)
      return false;
    for (let o = 0; o < expReq.operations.length; o++) {
      const expOp = expReq.operations[o]!;
      const actOp = actReq.operations[o]!;
      if (isDeepStrictEqual(expOp, actOp)) continue;
      const op = bundle.requests[r]?.operations[o];
      if (
        op?.kind !== "sql.exists" ||
        expOp.result.kind !== "values" ||
        actOp.id !== expOp.id ||
        actOp.result.kind !== "values"
      )
        return false;
      sawExistsMismatch = true;
    }
  }
  if (!sawExistsMismatch) return false;

  // Correlated sql.exists (and semi-join fallback for recursive policies) wraps the outer column
  // in WITH RECURSIVE "verdict_outer_column" AS (SELECT col AS "value"). PostgreSQL caches nested
  // InitPlans scanning that CTE from the first outer candidate row for allow, deny, or both.
  const allowOnly = evaluateBundle({ ...bundle, rules: { ...bundle.rules, denies: [] } });
  const denyAsAllow = evaluateBundle({
    ...bundle,
    rules: {
      ...bundle.rules,
      allows: bundle.rules.denies.map((rule) => ({
        ...rule,
        head: { ...rule.head, predicate: "allow" },
      })),
      denies: [],
    },
  });
  const contains = (values: GroundValue[], value: GroundValue) =>
    values.some((v) => compareGroundValues(v, value) === 0);
  const typeOf = (value: GroundValue) =>
    value.kind === "identity" ? value.entityType : value.kind;

  return expected.every((expReq, r) =>
    expReq.operations.every((expOp, o) => {
      const actOp = actual[r]!.operations[o]!;
      if (isDeepStrictEqual(expOp, actOp)) return true;
      const op = bundle.requests[r]!.operations[o]!;
      if (op.kind !== "sql.exists" || actOp.result.kind !== "values") return false;
      const allowRes = allowOnly[r]!.operations[o]!.result;
      const denyRes = denyAsAllow[r]!.operations[o]!.result;
      if (allowRes.kind !== "values" || denyRes.kind !== "values") return false;

      const domain = unique(op.candidateDomain);
      if (!actOp.result.values.every((value) => contains(domain, value))) return false;
      const groups = new Map<string, GroundValue[]>();
      for (const candidate of domain) {
        const type = typeOf(candidate);
        const list = groups.get(type);
        if (list) list.push(candidate);
        else groups.set(type, [candidate]);
      }

      return [...groups.values()].every((group) => {
        const first = group[0]!;
        const actualGroup =
          actOp.result.kind === "values"
            ? actOp.result.values.filter((value) => contains(group, value))
            : [];
        const modes: readonly [boolean, boolean][] = [
          [false, false],
          [true, false],
          [false, true],
          [true, true],
        ];
        return modes.some(([allowCached, denyCached]) => {
          const predicted = group.filter((candidate) => {
            const allowed = contains(allowRes.values, allowCached ? first : candidate);
            const denied = contains(denyRes.values, denyCached ? first : candidate);
            return allowed && !denied;
          });
          return isDeepStrictEqual(predicted, actualGroup);
        });
      });
    }),
  );
}

/**
 * Detect the SQLite bigint-as-TEXT comparison regression on any engine (shared by the
 * Level 1 and Level 2 campaigns): integer expressions ordered below TEXT parameters.
 */
export function isBigintComparison(
  bundle: SemanticBundle,
  expected: RequestResult[],
  actual: RequestResult[],
): boolean {
  // SQLite compares integer expressions below TEXT when a bigint binding is encoded as text.
  const rewrite = (
    condition: ConditionAst,
    bindings: SemanticBundle["requests"][number]["runtimeBindings"],
  ): ConditionAst => {
    if (condition.kind === "and" || condition.kind === "or")
      return { ...condition, items: condition.items.map((item) => rewrite(item, bindings)) };
    if (condition.kind !== "cmp") return condition;
    const textGlobal = (term: typeof condition.left) => {
      if (term.kind !== "global" || term.typeName !== "int") return false;
      const value = bindings[term.name];
      return value?.kind === "int" && !Number.isSafeInteger(Number(value.value));
    };
    const left = textGlobal(condition.left);
    const right = textGlobal(condition.right);
    if (left === right) return condition;
    if (condition.op === "eq")
      return {
        kind: "cmp",
        op: "eq",
        left: { kind: "const", value: { kind: "int", value: "0" } },
        right: { kind: "const", value: { kind: "int", value: "1" } },
      };
    return {
      ...condition,
      left: { kind: "const", value: { kind: "int", value: left ? "1" : "0" } },
      right: { kind: "const", value: { kind: "int", value: right ? "1" : "0" } },
    };
  };
  const alternative = bundle.requests.flatMap((request) => {
    const mutated = structuredClone({ ...bundle, requests: [request] });
    for (const rule of [...mutated.rules.helpers, ...mutated.rules.allows, ...mutated.rules.denies])
      if (rule.body) rule.body = rewrite(rule.body, request.runtimeBindings);
    return evaluateBundle(mutated);
  });
  return !isDeepStrictEqual(expected, alternative) && isDeepStrictEqual(actual, alternative);
}

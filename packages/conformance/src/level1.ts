import { isDeepStrictEqual } from "node:util";
import { compareGroundValues, evaluateBundle, verifyProofWitness } from "@useverdict/oracle";
import type {
  BundleOperation,
  ConditionAst,
  GroundValue,
  RequestResult,
  RuleTerm,
  SemanticBundle,
} from "@useverdict/oracle";
import type { TargetRequestResult, TargetWorkerResponse } from "./worker.js";
import { diffRequestResults } from "./worker.js";
import { lex } from "./sql-lexer.js";
import { generateBundle } from "./generator.js";
export type Failure = { signature: string; detail: string; known: boolean };
/** Build coordinated authorization operations without dropping the random query workload. */
export function campaignBundle(
  seed: string,
  mutual = false,
  extendedOperations = false,
  includeProve = false,
): SemanticBundle {
  const bundle = generateBundle({
    seed,
    extendedOperations,
    includeProve,
    level: "deductive",
    allowTimestamptz: false,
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

export function generateLevel1Bundle(seed: string, options: { includeProve?: boolean } = {}) {
  return campaignBundle(seed, false, false, options.includeProve);
}

function unique(values: GroundValue[]): GroundValue[] {
  return [...values]
    .sort(compareGroundValues)
    .filter((v, i, sorted) => i === 0 || compareGroundValues(v, sorted[i - 1]!) !== 0);
}

/** Assert authorization decisions over the candidate domain and exact filter sequence. */
export function crossOperationMismatch(
  bundle: SemanticBundle,
  results: TargetRequestResult[],
  allowUnsupportedTarget = false,
): string | null {
  for (const [r, request] of bundle.requests.entries()) {
    const returned = results[r];
    if (!returned || returned.id !== request.id) return `Missing request ${request.id}`;
    const operations = new Map(returned.operations.map((op) => [op.id, op.result]));
    for (const output of returned.operations) {
      if (output.result.kind !== "unsupported") continue;
      const op = request.operations.find((candidate) => candidate.id === output.id);
      if (
        !(
          isOptionalSkip(op, output.result.reason) ||
          (allowUnsupportedTarget && (op?.kind === "sql.exists" || op?.kind === "sql.enumerate"))
        ) ||
        !output.result.reason?.trim()
      )
        return `${request.id}/${output.id} unexpected unsupported result`;
    }
    const fragments = request.operations.filter((op) => op.kind === "sql.exists" && op.mode);
    const supported = fragments
      .map((op) => operations.get(op.id))
      .filter((result) => result?.kind !== "unsupported");
    if (supported.some((result) => !isDeepStrictEqual(result, supported[0])))
      return `${request.id} fragment modes disagree`;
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
        op.kind === "prove" ||
        op.kind === "query" ||
        (op.kind === "sql.exists" && op.pairs) ||
        op.kind === "authorize" ||
        op.action !== filter.action ||
        !isDeepStrictEqual(op.actor, filter.actor)
      )
        continue;
      const actual = operations.get(op.id);
      if (actual?.kind === "unsupported") continue;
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
  engine: string,
  bundle: SemanticBundle,
  expected: RequestResult[],
  response: TargetWorkerResponse,
  reference = evaluateBundle,
): Failure | null {
  if (!response.ok) {
    const { code, message } = response.error;
    if (
      engine === "postgres-1to1" &&
      /sql\.exists.*clause-scope|sql\.exists.*Clause goal must use the clause scope/s.test(message)
    )
      return { signature: "pg-clause-scope", detail: message, known: false };
    if (
      engine === "postgres-1to1" &&
      /(?:authorize|enumerate|filter|query|sql\.exists|sql\.enumerate).*\[(?:08P01|sql-query-failed)\].*bind message supplies .* parameters.*requires/s.test(
        message,
      )
    )
      return { signature: "pg-parameter-count", detail: message, known: false };
    if (engine === "postgres-1to1" && isMissingRelationRegression(bundle, code, message))
      return { signature: "pg-missing-relation", detail: message, known: false };
    return {
      signature: code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
      detail: message,
      known: false,
    };
  }
  const detail = compareCampaignResults(bundle, expected, engine, response.requests);
  const intra = crossOperationMismatch(bundle, response.requests);
  if (!detail && !intra) return null;
  if (
    detail &&
    engine === "postgres-1to1" &&
    isOuterColumnInitPlanRegression(bundle, expected, response.requests, reference)
  )
    return { signature: "pg-outer-column-initplan", detail, known: false };
  if (
    detail &&
    engine === "sqlite-split" &&
    isBigintComparison(bundle, expected, response.requests, reference)
  )
    return { signature: "sqlite-bigint-global", detail, known: false };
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
  actual: TargetRequestResult[],
  reference = evaluateBundle,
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
  const allowOnly = reference({ ...bundle, rules: { ...bundle.rules, denies: [] } });
  const denyAsAllow = reference({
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
  actual: TargetRequestResult[],
  reference = evaluateBundle,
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
    return reference(mutated);
  });
  return !isDeepStrictEqual(expected, alternative) && isDeepStrictEqual(actual, alternative);
}

/** Verify each certificate independently before comparing its decision to the reference. */
export function compareCampaignResults(
  bundle: SemanticBundle,
  expected: RequestResult[],
  engine: string,
  actual: TargetRequestResult[],
  allowUnsupported = false,
): string | null {
  const normalized = actual.map((result, r) => ({
    ...result,
    operations: result.operations.map((entry, o) => {
      const op = bundle.requests[r]?.operations[o];
      if (!op || entry.id !== op.id) return entry;
      if (entry.result.kind === "unsupported" && isOptionalSkip(op, entry.result.reason))
        return expected[r]?.operations[o] ?? entry;
      if (
        op.kind === "prove" &&
        entry.result.kind === "proof" &&
        verifyProofWitness(bundle, bundle.requests[r]!, op, entry.result)
      )
        return { ...entry, result: { kind: "boolean" as const, value: entry.result.value } };
      return entry;
    }),
  }));
  for (const [r, request] of bundle.requests.entries()) {
    for (const [o, op] of request.operations.entries()) {
      const entry = actual[r]?.operations[o];
      if (op.kind === "prove" && entry?.result.kind === "boolean")
        return `${request.id}/${op.id} missing proof certificate`;
    }
  }
  return diffRequestResults("reference", expected, engine, normalized, allowUnsupported);
}

/** Only the explicit capability limits for opt-in operations may bypass comparison. */
export function isOptionalSkip(op: BundleOperation | undefined, reason: string): boolean {
  return (
    (op?.kind === "prove" && reason === "prove-unsupported") ||
    (op?.kind === "sql.exists" && !!op.mode && reason === "paired-exists-unsupported")
  );
}

/** Compile both predicates into a single host parameter list, preserving the host prefix. */
export function composeExistsFragments(
  operation: Extract<BundleOperation, { kind: "sql.exists" }>,
  hostParameters: readonly unknown[],
  compile: (
    action: string,
    startParameter: number,
  ) => {
    sql: string;
    parameters: readonly unknown[];
    startParameter: number;
    nextParameter: number;
  },
): { sql: string[]; parameters: unknown[] } {
  if (!operation.fragments) throw new Error("Missing paired fragments");
  const parameters = [...hostParameters];
  const sql = operation.fragments.map(({ action }) => {
    const start = parameters.length + 1;
    const fragment = compile(action, start);
    if (
      fragment.startParameter !== start ||
      fragment.nextParameter !== start + fragment.parameters.length
    )
      throw new Error("Invalid fragment parameter offsets");
    const used = new Set(
      lex(fragment.sql, "pg")
        .filter((t) => t.kind === "parameter")
        .map((t) => Number(t.text.slice(1))),
    );
    if (
      used.size !== fragment.parameters.length ||
      [...used].some((slot) => slot < start || slot >= fragment.nextParameter)
    )
      throw new Error("Invalid fragment parameter offsets");
    parameters.push(...fragment.parameters);
    return fragment.sql;
  });
  return { sql, parameters };
}

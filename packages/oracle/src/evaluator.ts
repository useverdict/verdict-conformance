import { branches, ready } from "./conditions.js";
import {
  canonicalizeGroundValue,
  formatUtcTimestamptz,
  compareGroundValues,
  compareTuples,
  matchesComparison,
  uniqueTuples,
  valueType,
} from "./canonical.js";
import { projectTables } from "./mapping.js";
import {
  synthesizesAuthorize,
  reachableRules,
  validateSemanticBundle,
  strataFor,
  validateValue,
} from "./validate.js";
import type {
  DataInvariantAst,
  ProofStep,
  ProofAssumption,
  BundleOperation,
  BundleRequest,
  GroundFact,
  ProveOperation,
  ProofWitness,
  RuleAst,
  ConditionAst,
  GroundValue,
  OperationResult,
  RequestResult,
  RuleTerm,
  SemanticBundle,
} from "./types.js";

type Env = Map<string, GroundValue>;
type Relations = Map<string, GroundValue[][]>;
type Bindings = Record<string, GroundValue>;

function resolve(term: RuleTerm, env: Env, globals: Bindings): GroundValue | undefined {
  switch (term.kind) {
    case "var":
      return env.get(term.name);
    case "global":
      return globals[term.name];
    case "const":
      return term.value;
    case "wildcard":
      return undefined;
  }
}

function match(
  terms: RuleTerm[],
  tuple: GroundValue[],
  env: Env,
  globals: Bindings,
): Env | undefined {
  if (terms.length !== tuple.length) return undefined;
  const result = new Map(env);
  for (const [i, term] of terms.entries()) {
    const value = tuple[i]!;
    if ("typeName" in term && term.typeName && term.typeName !== valueType(value)) return undefined;
    if (term.kind === "wildcard") continue;
    const bound = resolve(term, result, globals);
    if (bound) {
      if (compareGroundValues(bound, value) !== 0) return undefined;
    } else if (term.kind === "var") result.set(term.name, value);
    else return undefined;
  }
  return result;
}

function* solve(
  condition: Exclude<ConditionAst, { kind: "and" | "or" }>,
  env: Env,
  relations: Relations,
  globals: Bindings,
): Generator<Env> {
  switch (condition.kind) {
    case "atom":
      for (const tuple of relations.get(condition.predicate) ?? []) {
        const matched = match(condition.terms, tuple, env, globals);
        if (matched) yield matched;
      }
      break;
    case "not":
      if (
        !(relations.get(condition.predicate) ?? []).some((tuple) =>
          match(condition.terms, tuple, env, globals),
        )
      )
        yield env;
      break;
    case "cmp": {
      const left = resolve(condition.left, env, globals);
      const right = resolve(condition.right, env, globals);
      if (left && right) {
        if (matchesComparison(condition.op, left, right)) yield env;
      } else if (condition.op === "eq") {
        const term = left ? condition.right : condition.left;
        const value = left ?? right;
        if (term.kind === "var" && value && term.typeName === valueType(value))
          yield new Map(env).set(term.name, value);
      }
      break;
    }
  }
}

function* solveAnd(
  items: Exclude<ConditionAst, { kind: "and" | "or" }>[],
  env: Env,
  relations: Relations,
  globals: Bindings,
  negativeFacts = relations,
): Generator<Env> {
  if (!items.length) {
    yield env;
    return;
  }
  // Positive atoms can introduce bindings before comparisons and negation.
  const index = items.findIndex((item) =>
    ready(item, (term) => resolve(term, env, globals) !== undefined),
  );
  if (index < 0) throw new Error("Unsafe conjunction");
  const remaining = items.filter((_, i) => i !== index);
  const item = items[index]!;
  for (const next of solve(item, env, item.kind === "not" ? negativeFacts : relations, globals))
    yield* solveAnd(remaining, next, relations, globals, negativeFacts);
}

/** Evaluate each request against its own finite, stratified relation closure. */
export function evaluateBundle(bundle: SemanticBundle): RequestResult[] {
  return evaluate(bundle, false);
}
/** Return replayable proof certificates for the stdio worker. */
export function evaluateWithProofs(bundle: SemanticBundle): RequestResult[] {
  return evaluate(bundle, true);
}
function evaluate(bundle: SemanticBundle, certificates: boolean): RequestResult[] {
  validateSemanticBundle(bundle);

  const base = bundle.level === "deductive" ? bundle.groundFacts : projectTables(bundle);
  return bundle.requests.map((request) => {
    const rules = reachableRules(bundle, request);
    const relations = closure(rules, strataFor(rules), base, request);
    return {
      id: request.id,
      operations: request.operations.map((operation) => ({
        id: operation.id,
        result:
          operation.kind === "prove" && certificates
            ? certificate(bundle, request, operation, relations)
            : evaluateOperation(operation, relations, synthesizesAuthorize(bundle)),
      })),
    };
  });
}

function closure(
  rules: RuleAst[],
  strata: Map<string, number>,
  base: GroundFact[],
  request: BundleRequest,
  positiveOnly = false,
  steps?: GroundFact[],
): Relations {
  const relations: Relations = new Map();
  const insert = (predicate: string, tuple: GroundValue[]) => {
    const tuples = relations.get(predicate) ?? [];
    if (tuples.some((existing) => compareTuples(existing, tuple) === 0)) return false;
    steps?.push({ predicate, terms: tuple });
    tuples.push(tuple.map(canonicalizeGroundValue));
    relations.set(predicate, tuples);
    return true;
  };
  for (const fact of [...base, ...request.contextFacts])
    insert(fact.relation ?? fact.predicate, fact.terms);
  for (const stratum of [...new Set(strata.values())].sort((a, b) => a - b)) {
    const group = rules.filter((rule) => strata.get(rule.head.predicate) === stratum);
    let changed = true;
    while (changed) {
      changed = false;
      for (const rule of group) {
        const environments = branches(rule.body)
          .filter((branch) => !positiveOnly || branch.every((item) => item.kind === "atom"))
          .flatMap((branch) => [
            ...solveAnd(branch, new Map(), relations, request.runtimeBindings),
          ]);
        for (const env of environments) {
          const tuple = rule.head.terms.map((term) => {
            const value = resolve(term, env, request.runtimeBindings);
            if (!value) throw new Error("Unbound rule head");
            return value;
          });
          if (insert(rule.head.predicate, tuple)) changed = true;
        }
      }
    }
  }
  return relations;
}

function containsFact(relations: Relations, fact: GroundFact): boolean {
  return (relations.get(fact.relation ?? fact.predicate) ?? []).some(
    (tuple) => compareTuples(tuple, fact.terms) === 0,
  );
}

function decision(relations: Relations, goal: GroundFact, authorization: boolean) {
  if (authorization && goal.predicate === "authorize")
    return (
      containsFact(relations, { predicate: "allow", terms: goal.terms }) &&
      !containsFact(relations, { predicate: "deny", terms: goal.terms })
    );
  return containsFact(relations, goal);
}
function baseFacts(bundle: SemanticBundle) {
  return bundle.level === "deductive" ? bundle.groundFacts : projectTables(bundle);
}
function certificate(
  bundle: SemanticBundle,
  request: BundleRequest,
  goal: ProveOperation,
  full: Relations,
): ProofWitness {
  const auth = synthesizesAuthorize(bundle);
  const value = decision(full, goal, auth);
  const steps: GroundFact[] = [];
  if (value) {
    const rules = reachableRules(bundle, { ...request, operations: [goal] });
    const positive = closure(rules, strataFor(rules), baseFacts(bundle), request, true, steps);
    if (!decision(positive, goal, auth)) steps.length = 0;
    else if (auth && goal.predicate === "authorize")
      steps.push({ predicate: "authorize", terms: goal.terms });
  }
  return { kind: "proof", value, steps };
}

function invariantLeaves(inv: DataInvariantAst) {
  return [...inv.conclusion, ...branches(inv.premise).flat()];
}
/** Context activation depends on this request's explicit facts, even for mapped predicates. */
export function invariantActive(
  bundle: SemanticBundle,
  request: BundleRequest,
  inv: DataInvariantAst,
) {
  return invariantLeaves(inv).every(
    (c) =>
      !("predicate" in c) ||
      !bundle.declarations.predicates.some((d) => d.name === c.predicate && d.acceptContext) ||
      request.contextFacts.some((f) => f.predicate === c.predicate),
  );
}
function holds(
  bundle: SemanticBundle,
  request: BundleRequest,
  inv: DataInvariantAst,
  relations: Relations,
) {
  if (!invariantActive(bundle, request, inv)) return true;
  const conclusion = branches({ kind: "and", items: inv.conclusion })[0]!;
  for (const branch of branches(inv.premise)) {
    for (const env of solveAnd(branch, new Map(), relations, {})) {
      if (solveAnd(conclusion, env, relations, {}).next().done !== inv.negated) return false;
    }
  }
  return true;
}
/** Evaluate a validated invariant against the projected base and request context. */
export function holdsDataInvariant(
  bundle: SemanticBundle,
  request: BundleRequest,
  inv: DataInvariantAst,
) {
  return holds(bundle, request, inv, closure([], new Map(), baseFacts(bundle), request));
}
/** Share the base projection across all invariants in one request. */
export function holdsDataInvariants(bundle: SemanticBundle, request: BundleRequest) {
  const relations = closure([], new Map(), baseFacts(bundle), request);
  return (bundle.dataInvariants ?? []).every((inv) => holds(bundle, request, inv, relations));
}

function entails(
  inv: DataInvariantAst,
  step: ProofStep,
  known: Relations,
  initial: Relations,
  bundle: SemanticBundle,
  request: BundleRequest,
) {
  const head = inv.conclusion[0];
  if (inv.negated || !head || !inv.premise) return false;
  if (head.kind === "atom") {
    const env = match(head.terms, step.terms, new Map(), {});
    return (
      head.predicate === step.predicate &&
      !!env &&
      branches(inv.premise).some((branch) => !solveAnd(branch, env, known, {}, initial).next().done)
    );
  }
  if (
    head.kind !== "cmp" ||
    head.op !== "eq" ||
    step.terms.length !== 1 ||
    !bundle.declarations.predicates.some((d) => d.name === step.predicate && d.acceptContext) ||
    !request.contextFacts.some((f) => f.predicate === step.predicate)
  )
    return false;
  return branches(inv.premise).some((branch) =>
    branch.some((item, i) => {
      if (item.kind !== "atom" || item.predicate !== step.predicate || item.terms.length !== 1)
        return false;
      return [
        [head.left, head.right],
        [head.right, head.left],
      ].some(([member, other]) => {
        if (
          member?.kind !== "var" ||
          item.terms[0]?.kind !== "var" ||
          member.name !== item.terms[0].name ||
          !other
        )
          return false;
        const rest = branch.filter((_, j) => i !== j);
        const env = match([other], step.terms, new Map(), {});
        if (!env) return false;
        // The elided member must come from the context, never from the proposed step.
        return request.contextFacts.some((f) => {
          if (f.predicate !== step.predicate) return false;
          const binding = match([member], f.terms, env, {});
          return !!binding && !solveAnd(rest, binding, known, {}, initial).next().done;
        });
      });
    }),
  );
}
function typedFact(bundle: SemanticBundle, step: ProofStep) {
  if (
    !step ||
    typeof step.predicate !== "string" ||
    !Array.isArray(step.terms) ||
    (step.assumedBy !== undefined && typeof step.assumedBy !== "string")
  )
    return false;
  step.terms.forEach(validateValue);
  const name = step.relation ?? step.predicate;
  const decl = bundle.declarations.predicates.find((d) => d.name === name);
  if (decl)
    return (
      decl.argTypes.length === step.terms.length &&
      decl.argTypes.every((t, i) => valueType(step.terms[i]!) === t)
    );
  return (
    bundle.profile !== "general" &&
    ["allow", "deny", "authorize"].includes(name) &&
    step.terms.length === 3 &&
    step.terms[1]?.kind === "string" &&
    [step.terms[0], step.terms[2]].every(
      (t) => t?.kind === "identity" && bundle.declarations.entities.includes(t.entityType),
    )
  );
}
function citations(bundle: SemanticBundle, request: BundleRequest, w: ProofWitness) {
  if (
    w.kind !== "proof" ||
    typeof w.value !== "boolean" ||
    !Array.isArray(w.steps) ||
    (w.assumptions !== undefined && (!Array.isArray(w.assumptions) || !w.assumptions.length)) ||
    (!w.value && (w.steps.length || w.assumptions !== undefined))
  )
    return;
  const cited = new Map<string, DataInvariantAst>();
  for (const entry of w.assumptions ?? []) {
    const inv = bundle.dataInvariants?.find((i) => i.id === entry.id);
    if (
      !inv ||
      cited.has(entry.id) ||
      !invariantActive(bundle, request, inv) ||
      Object.keys(entry).some((k) => !["id", "label", "rule", "rationale"].includes(k)) ||
      (["id", "label", "rule", "rationale"] as (keyof ProofAssumption)[]).some(
        (k) => entry[k] !== inv[k],
      )
    )
      return;
    cited.set(entry.id, inv);
  }
  const seen: Relations = new Map();
  for (const step of w.steps) {
    if (
      !typedFact(bundle, step) ||
      (step.assumedBy !== undefined &&
        (!cited.has(step.assumedBy) ||
          (step.relation !== undefined && step.relation !== step.predicate))) ||
      (cited.size && containsFact(seen, step))
    )
      return;
    const name = step.relation ?? step.predicate;
    seen.set(name, [...(seen.get(name) ?? []), step.terms]);
  }
  return cited;
}

/** Replay each citation and positive rule in order against the request's decision. */
export function verifyProofWitness(
  bundle: SemanticBundle,
  request: BundleRequest,
  goal: ProveOperation,
  witness: ProofWitness,
): boolean {
  validateSemanticBundle({ ...bundle, requests: [{ ...request, operations: [goal] }] });
  try {
    const cited = citations(bundle, request, witness);
    if (!cited) return false;
    const rules = reachableRules(bundle, { ...request, operations: [goal] });
    const base = baseFacts(bundle),
      strata = strataFor(rules),
      auth = synthesizesAuthorize(bundle);
    const full = closure(rules, strata, base, request);
    if (witness.value !== decision(full, goal, auth)) return false;
    if (!witness.value) return true;
    if (!witness.steps.length)
      return cited.size > 0 || !decision(closure(rules, strata, base, request, true), goal, auth);
    const known: Relations = new Map();
    const initial = closure([], new Map(), base, request);
    for (const step of witness.steps) {
      const relation = step.relation ?? step.predicate;
      const grounded =
        step.assumedBy !== undefined
          ? entails(cited.get(step.assumedBy)!, step, known, initial, bundle, request)
          : containsFact(initial, step) ||
            (auth &&
              relation === "authorize" &&
              containsFact(known, { predicate: "allow", terms: step.terms }) &&
              !containsFact(full, { predicate: "deny", terms: step.terms })) ||
            rules.some(
              (rule) =>
                rule.head.predicate === relation &&
                branches(rule.body).some((branch) => {
                  if (branch.some((item) => item.kind === "not")) return false;
                  const env = match(
                    rule.head.terms,
                    step.terms,
                    new Map(),
                    request.runtimeBindings,
                  );
                  return (
                    !!env && !solveAnd(branch, env, known, request.runtimeBindings).next().done
                  );
                }),
            );
      if (!grounded) return false;
      known.set(relation, [...(known.get(relation) ?? []), step.terms]);
    }
    return containsFact(known, goal);
  } catch {
    return false;
  }
}

function evaluateOperation(
  operation: BundleOperation,
  relations: Relations,
  authorization = true,
): OperationResult {
  if (operation.kind === "prove")
    return { kind: "boolean", value: decision(relations, operation, authorization) };
  if (operation.kind === "query") {
    const tuples: GroundValue[][] = [];
    for (const tuple of relations.get(operation.relation ?? operation.predicate) ?? []) {
      const free = new Map<string, GroundValue>();
      const matches =
        operation.args.length === tuple.length &&
        operation.args.every((arg, i) => {
          const value = tuple[i]!;
          if ("bound" in arg) return compareGroundValues(arg.bound, value) === 0;
          if (arg.typeName && arg.typeName !== valueType(value)) return false;
          const existing = free.get(arg.free);
          if (existing) return compareGroundValues(existing, value) === 0;
          free.set(arg.free, value);
          return true;
        });
      if (matches) tuples.push([...free.values()]);
    }
    return { kind: "tuples", tuples: uniqueTuples(tuples) };
  }
  const authorized = (
    resource: GroundValue,
    actor = operation.actor,
    action = operation.action,
  ) => {
    const tuple: GroundValue[] = [actor, { kind: "string", value: action }, resource];
    const contains = (predicate: string) =>
      (relations.get(predicate) ?? []).some((candidate) => compareTuples(candidate, tuple) === 0);
    return contains("allow") && !contains("deny");
  };
  if (operation.kind === "sql.exists" && operation.pairs) {
    const fragments = operation.fragments ?? [{ action: operation.action }];
    return {
      kind: "tuples",
      tuples: uniqueTuples(
        operation.pairs.map(([actor, resource]) => [
          actor,
          resource,
          ...fragments.map((fragment) => ({
            kind: "bool" as const,
            value: authorized(resource, actor, fragment.action),
          })),
        ]),
      ),
    };
  }
  if (operation.kind === "authorize")
    return { kind: "boolean", value: authorized(operation.resource) };
  if (operation.kind === "filter")
    return {
      kind: "values",
      values: operation.candidates
        .filter((value) => authorized(value))
        .map(canonicalizeGroundValue),
    };
  const domain =
    operation.kind === "enumerate"
      ? (relations.get("allow") ?? []).map((tuple) => tuple[2]!)
      : operation.candidateDomain;
  const values = domain.filter(
    (value) =>
      authorized(value) &&
      (!("resourceType" in operation) || valueType(value) === operation.resourceType),
  );
  return {
    kind: "values",
    values: uniqueTuples(values.map((value) => [canonicalizeGroundValue(value)])).map(
      (tuple) => tuple[0]!,
    ),
  };
}

function shaped(
  bundle: SemanticBundle,
  request: BundleRequest,
  op: BundleOperation,
  result: OperationResult,
) {
  const typed = (v: GroundValue, types: string[]) => {
    validateValue(v);
    return (
      types.includes(valueType(v)) &&
      (v.kind !== "timestamptz" || formatUtcTimestamptz(v.epochMicros) === v.iso)
    );
  };
  const ordered = (tuples: GroundValue[][]) =>
    tuples.every((t, i) => i === 0 || compareTuples(tuples[i - 1]!, t) < 0);
  if (op.kind === "prove")
    return (
      result.kind === "proof" &&
      !!citations(bundle, request, result) &&
      (!result.steps.length ||
        result.steps.some(
          (s) =>
            (s.relation ?? s.predicate) === (op.relation ?? op.predicate) &&
            compareTuples(s.terms, op.terms) === 0,
        ))
    );
  if (op.kind === "authorize")
    return result.kind === "boolean" && typeof result.value === "boolean";
  if (op.kind === "query" || (op.kind === "sql.exists" && op.pairs)) {
    if (result.kind !== "tuples" || !Array.isArray(result.tuples)) return false;
    if (op.kind === "query") {
      const decl = bundle.declarations.predicates.find(
        (d) => d.name === (op.relation ?? op.predicate),
      )!;
      const types = new Map<string, string>();
      op.args.forEach((arg, i) => {
        if ("free" in arg && !types.has(arg.free)) types.set(arg.free, decl.argTypes[i]!);
      });
      const columns = [...types.values()];
      return (
        result.tuples.every(
          (t) =>
            Array.isArray(t) &&
            t.length === columns.length &&
            t.every((v, i) => typed(v, [columns[i]!])),
        ) && ordered(result.tuples)
      );
    }
    return (
      result.tuples.every(
        (t) =>
          Array.isArray(t) &&
          t.length === 2 + (op.fragments?.length ?? 1) &&
          op.pairs!.some((pair) => pair.every((v, i) => typed(t[i]!, [valueType(v)]))) &&
          t.slice(2).every((v) => typed(v, ["bool"])),
      ) && ordered(result.tuples)
    );
  }
  if (result.kind !== "values" || !Array.isArray(result.values)) return false;
  const types =
    "resourceType" in op
      ? [op.resourceType]
      : (op.kind === "filter" ? op.candidates : op.candidateDomain).map(valueType);
  return (
    result.values.every((v) => typed(v, types)) &&
    (op.kind === "filter" || ordered(result.values.map((v) => [v])))
  );
}

/** Require exact decisions on satisfying requests and typed wire results on stale data. */
export function guardedConformsRequest(
  bundle: SemanticBundle,
  request: BundleRequest,
  actual: RequestResult,
): boolean {
  try {
    const expected = evaluateBundle({ ...bundle, requests: [request] })[0]!;
    const exact = holdsDataInvariants(bundle, request);
    return (
      actual.id === request.id &&
      actual.operations.length === request.operations.length &&
      request.operations.every((op, i) => {
        const entry = actual.operations[i]!;
        if (entry.id !== op.id) return false;
        const result = entry.result;
        if (op.kind === "prove" && result.kind === "boolean")
          return result.value === (expected.operations[i]!.result as { value: boolean }).value;
        if (!shaped(bundle, request, op, result)) return false;
        if (!exact) return true;
        if (op.kind === "prove")
          return result.kind === "proof" && verifyProofWitness(bundle, request, op, result);
        const ref = expected.operations[i]!.result;
        if (result.kind === "boolean" && ref.kind === "boolean") return result.value === ref.value;
        if (result.kind === "values" && ref.kind === "values")
          return compareTuples(result.values, ref.values) === 0;
        return (
          result.kind === "tuples" &&
          ref.kind === "tuples" &&
          result.tuples.length === ref.tuples.length &&
          result.tuples.every((t, j) => compareTuples(t, ref.tuples[j]!) === 0)
        );
      })
    );
  } catch {
    return false;
  }
}

/** Check the complete ordered response, including request and operation identities. */
export function verifyGuardedResults(bundle: SemanticBundle, actual: RequestResult[]) {
  return (
    Array.isArray(actual) &&
    actual.length === bundle.requests.length &&
    bundle.requests.every((r, i) => guardedConformsRequest(bundle, r, actual[i]!))
  );
}

import { branches, ready } from "./conditions.js";
import {
  canonicalizeGroundValue,
  compareGroundValues,
  compareTuples,
  matchesComparison,
  uniqueTuples,
  valueType,
} from "./canonical.js";
import { projectTables } from "./mapping.js";
import { validateSemanticBundle, strataFor, validateValue } from "./validate.js";
import type {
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
  for (const next of solve(items[index]!, env, relations, globals))
    yield* solveAnd(remaining, next, relations, globals);
}

/** Evaluate each request against its own finite, stratified relation closure. */
export function evaluateBundle(bundle: SemanticBundle): RequestResult[] {
  validateSemanticBundle(bundle);
  const rules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
  const strata = strataFor(rules);
  const base = bundle.level === "deductive" ? bundle.groundFacts : projectTables(bundle);
  return bundle.requests.map((request) => {
    const relations = closure(rules, strata, base, request);
    return {
      id: request.id,
      operations: request.operations.map((operation) => ({
        id: operation.id,
        result: evaluateOperation(operation, relations),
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
): Relations {
  const relations: Relations = new Map();
  const insert = (predicate: string, tuple: GroundValue[]) => {
    const tuples = relations.get(predicate) ?? [];
    if (tuples.some((existing) => compareTuples(existing, tuple) === 0)) return false;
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

/** Check a bound query against the full decision and replay positive steps in certificate order. */
export function verifyProofWitness(
  bundle: SemanticBundle,
  request: BundleRequest,
  goal: ProveOperation,
  witness: ProofWitness,
): boolean {
  validateSemanticBundle({ ...bundle, requests: [{ ...request, operations: [goal] }] });
  if (witness.kind !== "proof" || !Array.isArray(witness.steps)) return false;
  const rules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
  const base = bundle.level === "deductive" ? bundle.groundFacts : projectTables(bundle);
  const strata = strataFor(rules);
  const decision = containsFact(closure(rules, strata, base, request), goal);
  if (witness.value !== decision) return false;
  if (!decision) return witness.steps.length === 0;
  if (!witness.steps.length)
    return !containsFact(closure(rules, strata, base, request, true), goal);

  const known: Relations = new Map();
  const initial = [...base, ...request.contextFacts];
  for (const step of witness.steps) {
    if (!step || typeof step.predicate !== "string" || !Array.isArray(step.terms)) return false;
    try {
      step.terms.forEach(validateValue);
      const relation = step.relation ?? step.predicate;
      const grounded =
        initial.some(
          (fact) =>
            (fact.relation ?? fact.predicate) === relation &&
            compareTuples(fact.terms, step.terms) === 0,
        ) ||
        rules.some(
          (rule) =>
            rule.head.predicate === relation &&
            branches(rule.body).some((branch) => {
              if (!branch.every((item) => item.kind === "atom")) return false;
              const env = match(rule.head.terms, step.terms, new Map(), request.runtimeBindings);
              return (
                env !== undefined &&
                !solveAnd(branch, env, known, request.runtimeBindings).next().done
              );
            }),
        );
      if (!grounded) return false;
      known.set(relation, [...(known.get(relation) ?? []), step.terms]);
    } catch {
      return false;
    }
  }
  return containsFact(known, goal);
}

function evaluateOperation(operation: BundleOperation, relations: Relations): OperationResult {
  if (operation.kind === "prove")
    return { kind: "boolean", value: containsFact(relations, operation) };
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

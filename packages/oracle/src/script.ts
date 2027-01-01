import { compareGroundValues, compareTuples, valueType } from "./canonical.js";
import { evaluateBundle } from "./evaluator.js";
import { validateSemanticBundle, validateValue } from "./validate.js";
import type {
  BundleRequest,
  GroundFact,
  GroundValue,
  RequestResult,
  RuleAst,
  SemanticBundle,
} from "./types.js";

export type ScriptPatternTerm =
  | { kind: "exact"; value: GroundValue }
  | { kind: "wildcard" }
  | { kind: "qualified"; typeName: string }
  | { kind: "named"; name: string; typeName?: string };
export type ScriptDelete = { predicate?: string; terms: ScriptPatternTerm[]; tags: string[] };
export type ScriptInsert = { predicate: string; terms: GroundValue[]; tags: string[] };
export type MutableRule = { rule: RuleAst; tags: string[] };
export type ScriptStep =
  | { kind: "setPolicy"; policy: SemanticBundle; mutableRules?: MutableRule[] }
  | { kind: "mutate"; deletes: ScriptDelete[]; inserts: ScriptInsert[] }
  | { kind: "letGlobal"; name: string; value: GroundValue }
  | ({ kind: "evaluate" } & Pick<BundleRequest, "id" | "operations"> &
      Partial<Pick<BundleRequest, "runtimeBindings" | "contextFacts">>);
export type ScriptBundle = {
  version: 1;
  seed: string;
  steps: ScriptStep[];
  renderedScriptVd?: string;
};
export type ScriptStepResult = RequestResult;

const programOwner = Symbol("program");
const untagged = Symbol("untagged");
type Owner = string | typeof programOwner | typeof untagged;
type Entry = { fact: GroundFact; owners: Set<Owner> };

/** Validate each transition against its active policy before applying the batch. */
export function validateScriptBundle(input: unknown): asserts input is ScriptBundle {
  scriptSnapshots(input as ScriptBundle);
}

/** Return one result per evaluation, in script order. */
export function evaluateScript(bundle: ScriptBundle): ScriptStepResult[] {
  return scriptSnapshots(bundle).flatMap(evaluateBundle);
}

/** Materialize independent requests for certificate replay and external evaluators. */
export function scriptSnapshots(bundle: ScriptBundle): SemanticBundle[] {
  if (
    bundle?.version !== 1 ||
    typeof bundle.seed !== "string" ||
    !Array.isArray(bundle.steps) ||
    bundle.steps[0]?.kind !== "setPolicy"
  )
    throw Error("Invalid script");
  let policy: SemanticBundle | undefined;
  let store: Entry[] = [];
  let rules: { rule: RuleAst; owner: Owner }[] = [];
  let bindings: BundleRequest["runtimeBindings"] = {};
  const snapshots: SemanticBundle[] = [];
  const insert = (fact: GroundFact, owners: Owner[]) => {
    let entry = store.find(
      (e) =>
        (e.fact.relation ?? e.fact.predicate) === (fact.relation ?? fact.predicate) &&
        compareTuples(e.fact.terms, fact.terms) === 0,
    );
    if (!entry) {
      entry = { fact, owners: new Set() };
      store.push(entry);
    }
    for (const owner of owners) entry.owners.add(owner);
  };
  for (const step of bundle.steps) {
    if (step.kind === "setPolicy") {
      policy = step.policy;
      validateSemanticBundle(policy);
      if (policy.level !== "deductive" || policy.requests.length)
        throw Error("Invalid script policy");
      for (const entry of store) entry.owners.delete(programOwner);
      store = store.filter((e) => e.owners.size);
      for (const fact of policy.groundFacts) insert(fact, [programOwner]);
      rules = rules.filter((entry) => entry.owner !== programOwner);
      for (const rule of [...policy.rules.helpers, ...policy.rules.allows, ...policy.rules.denies])
        rules.push({ rule, owner: programOwner });
      if (step.mutableRules !== undefined && !Array.isArray(step.mutableRules))
        throw Error("Invalid mutable rules");
      for (const { rule, tags } of step.mutableRules ?? []) {
        checkTags(tags);
        for (const owner of tags.length ? new Set(tags) : ([untagged] as const))
          rules.push({ rule, owner });
      }
      policy = { ...policy, rules: activeRules(rules) };
      validateSemanticBundle({ ...policy, groundFacts: store.map((e) => e.fact) });
      continue;
    }
    if (!policy) throw Error("Missing policy");
    switch (step.kind) {
      case "mutate":
        for (const d of step.deletes) checkDelete(policy, d);
        for (const i of step.inserts) checkTags(i.tags);
        validateSemanticBundle({
          ...policy,
          groundFacts: step.inserts.map(({ predicate, terms }) => ({ predicate, terms })),
        });
        for (const d of step.deletes) {
          for (const entry of store)
            if (matches(d, entry.fact)) {
              if (d.tags.length) for (const tag of d.tags) entry.owners.delete(tag);
              else
                for (const owner of entry.owners)
                  if (owner !== programOwner) entry.owners.delete(owner);
            }
          store = store.filter((e) => e.owners.size);
          if (d.predicate === undefined) rules = rules.filter((entry) => entry.owner !== d.tags[0]);
        }
        policy = { ...policy, rules: activeRules(rules) };
        for (const { predicate, terms, tags } of step.inserts)
          insert({ predicate, terms }, tags.length ? tags : [untagged]);
        break;
      case "letGlobal":
        validateValue(step.value);
        if (
          !policy.declarations.globals.some(
            (g) => g.name === step.name && g.typeName === valueType(step.value),
          )
        )
          throw Error("Invalid binding");
        bindings = { ...bindings, [step.name]: step.value };
        break;
      case "evaluate": {
        const snapshot = {
          ...policy,
          groundFacts: store.map((e) => e.fact),
          requests: [
            {
              id: step.id,
              operations: step.operations,
              contextFacts: step.contextFacts ?? [],
              runtimeBindings: { ...bindings, ...step.runtimeBindings },
            },
          ],
        };
        validateSemanticBundle(snapshot);
        snapshots.push(snapshot);
        break;
      }
      default:
        throw Error("Invalid script step");
    }
  }
  return snapshots;
}

/** A rule can survive removal of one owner through another assertion. */
function activeRules(entries: { rule: RuleAst; owner: Owner }[]): SemanticBundle["rules"] {
  const groups: SemanticBundle["rules"] = { helpers: [], allows: [], denies: [] };
  const seen = new Set<string>();
  for (const { rule } of entries) {
    const key = JSON.stringify(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    const predicate = rule.head.predicate;
    groups[predicate === "allow" ? "allows" : predicate === "deny" ? "denies" : "helpers"].push(
      rule,
    );
  }
  return groups;
}

function checkTags(tags: string[]) {
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string" || !t || t.startsWith("_")))
    throw Error("Invalid tag");
}

function checkDelete(policy: SemanticBundle, d: ScriptDelete) {
  checkTags(d.tags);
  if (d.tags.length > 1) throw Error("Expected at most one delete tag");
  if (!Array.isArray(d.terms)) throw Error("Invalid delete");
  if (d.predicate === undefined) {
    if (!d.tags.length || d.terms.length) throw Error("Invalid tag delete");
    return;
  }
  const decl = policy.declarations.predicates.find((p) => p.name === d.predicate);
  if (decl?.kind !== "fact" || decl.argTypes.length !== d.terms.length)
    throw Error("Invalid delete");
  const names = new Map<string, string>();
  for (const [index, term] of d.terms.entries()) {
    const type = decl.argTypes[index]!;
    if (term.kind === "wildcard") continue;
    if (term.kind === "exact") {
      validateValue(term.value);
      if (valueType(term.value) !== type) throw Error("Invalid delete type");
      continue;
    }
    if (term.kind === "named") {
      if (typeof term.name !== "string" || !term.name || (names.get(term.name) ?? type) !== type)
        throw Error("Invalid delete variable");
      names.set(term.name, type);
    } else if (term.kind !== "qualified" || !term.typeName) throw Error("Invalid delete pattern");
    if (term.typeName !== undefined && term.typeName !== type) throw Error("Invalid delete type");
  }
}

function matches(d: ScriptDelete, fact: GroundFact) {
  if (d.predicate === undefined) return true;
  if (d.predicate !== (fact.relation ?? fact.predicate)) return false;
  const names = new Map<string, GroundValue>();
  return d.terms.every((term, index) => {
    const value = fact.terms[index]!;
    if (term.kind === "exact") return compareGroundValues(term.value, value) === 0;
    if (term.kind !== "named") return true;
    const previous = names.get(term.name);
    names.set(term.name, value);
    return !previous || compareGroundValues(previous, value) === 0;
  });
}

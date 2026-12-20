import type { BindingsResult, Fact, GroundTerm, Query, Term } from "@useverdict/engine";
import { compareGroundValues, uniqueTuples } from "@useverdict/oracle";
import type { BundleOperation, BundleRequest, GroundFact, GroundValue } from "@useverdict/oracle";
import { parseInt64 } from "@useverdict/values";

/** Convert a SemanticBundle type name to Verdict `.vd` / engine qualifier spelling. */
export function toVdQualifier(typeName: string): string {
  return typeName === "bool" ? "boolean" : typeName;
}

/** Return the logical type name of a GroundValue. */
export function groundValueType(value: GroundValue): string {
  return value.kind === "identity" ? value.entityType : value.kind;
}

/** Convert an oracle GroundValue into a `@useverdict/engine` GroundTerm. */
export function groundValueToTerm(value: GroundValue): GroundTerm {
  switch (value.kind) {
    case "identity":
      return { kind: "identity", type: value.entityType, id: value.id };
    case "string":
      return { kind: "constant", value: value.value };
    case "bool":
      return { kind: "constant", value: value.value };
    case "int":
      return { kind: "constant", value: parseInt64(value.value) };
    case "timestamptz":
      throw new Error("@useverdict/*@0.3.0-alpha.1 does not support timestamptz values");
  }
}

/** Convert a `@useverdict/engine` GroundTerm back into an oracle GroundValue. */
export function termToGroundValue(term: GroundTerm): GroundValue {
  if (term.kind === "identity") {
    return { kind: "identity", entityType: term.type, id: term.id };
  }
  const value = term.value;
  if (typeof value === "string") return { kind: "string", value };
  if (typeof value === "boolean") return { kind: "bool", value };
  if (typeof value === "number" || typeof value === "bigint") {
    return { kind: "int", value: value.toString() };
  }
  throw new Error(`Unsupported engine constant value: ${String(value)}`);
}

/** Convert an oracle GroundFact into a `@useverdict/engine` Fact. */
export function groundFactToEngineFact(fact: GroundFact): Fact {
  return {
    name: fact.predicate,
    terms: fact.terms.map(groundValueToTerm),
  };
}

/** Convert a BundleRequest's runtimeBindings and contextFacts to Verdict evaluation options. */
export function buildEvaluationOptions(request: BundleRequest): {
  runtimeBindings?: Record<string, GroundTerm>;
  contextFacts?: Fact[];
} {
  const runtimeEntries = Object.entries(request.runtimeBindings);
  const runtimeBindings =
    runtimeEntries.length > 0
      ? Object.fromEntries(runtimeEntries.map(([name, val]) => [name, groundValueToTerm(val)]))
      : undefined;
  const contextFacts =
    request.contextFacts.length > 0 ? request.contextFacts.map(groundFactToEngineFact) : undefined;
  return {
    ...(runtimeBindings ? { runtimeBindings } : {}),
    ...(contextFacts ? { contextFacts } : {}),
  };
}

/** Deduplicate and canonically sort GroundValue arrays per the SemanticBundle specification. */
export function canonicalizeValues(values: readonly GroundValue[]): GroundValue[] {
  return uniqueTuples(values.map((v) => [v])).map((tuple) => tuple[0]!);
}

/** Build a Verdict engine Query and ordered list of distinct free variable names. */
export function buildEngineQuery(operation: Extract<BundleOperation, { kind: "query" }>): {
  query: Query;
  freeVarNames: string[];
} {
  const freeVarNames: string[] = [];
  const seenFree = new Set<string>();
  const terms: Term[] = operation.args.map((arg) => {
    if ("bound" in arg) return groundValueToTerm(arg.bound);
    if (!seenFree.has(arg.free)) {
      seenFree.add(arg.free);
      freeVarNames.push(arg.free);
    }
    return {
      kind: "variable",
      name: arg.free,
      ...(arg.typeName ? { qualifier: toVdQualifier(arg.typeName) } : {}),
    };
  });
  return { query: { name: operation.predicate, terms }, freeVarNames };
}

/** Convert engine BindingsResult rows into canonically sorted GroundValue tuples. */
export function bindingsToTuples(
  rows: BindingsResult,
  freeVarNames: readonly string[],
): GroundValue[][] {
  const tuples = rows.map((row) =>
    freeVarNames.map((name) => {
      const bound = row[name];
      if (!bound) {
        throw new Error(`Missing binding for free variable "${name}" in query result`);
      }
      return termToGroundValue(bound);
    }),
  );
  return uniqueTuples(tuples);
}

/** Check whether a GroundValue appears in a candidate domain using canonical equality. */
export function domainContains(domain: readonly GroundValue[], target: GroundValue): boolean {
  return domain.some((candidate) => compareGroundValues(candidate, target) === 0);
}

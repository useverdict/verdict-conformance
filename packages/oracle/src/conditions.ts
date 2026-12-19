import type { ConditionAst, RuleTerm } from "./types.js";

type Literal = Exclude<ConditionAst, { kind: "and" | "or" }>;

/** Expand alternatives so every conjunction can schedule its own bindings. */
export function branches(condition: ConditionAst | undefined): Literal[][] {
  if (!condition) return [[]];
  if (condition.kind === "or") return condition.items.flatMap(branches);
  if (condition.kind === "and") {
    return condition.items.reduce<Literal[][]>(
      (prefixes, item) =>
        prefixes.flatMap((prefix) => branches(item).map((suffix) => [...prefix, ...suffix])),
      [[]],
    );
  }
  return [[condition]];
}

/** A positive atom or equality with a known operand can bind new variables. */
export function ready(condition: Literal, bound: (term: RuleTerm) => boolean): boolean {
  switch (condition.kind) {
    case "atom":
      return true;
    case "not":
      return condition.terms.every((term) => term.kind === "wildcard" || bound(term));
    case "cmp":
      return condition.op === "eq"
        ? (bound(condition.left) && (bound(condition.right) || condition.right.kind === "var")) ||
            (bound(condition.right) && condition.left.kind === "var")
        : bound(condition.left) && bound(condition.right);
  }
}

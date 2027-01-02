import { formatUtcTimestamptz } from "@useverdict/oracle";
import type {
  DataInvariantAst,
  ComparisonOp,
  ConditionAst,
  GroundValue,
  RuleAst,
  RuleTerm,
  SemanticBundle,
  TableMappingDecl,
  WhereAst,
} from "@useverdict/oracle";

const RULE_COMP_OPS: Record<ComparisonOp, string> = {
  eq: "=",
  neq: "!=",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
};

const WHERE_COMP_OPS: Record<ComparisonOp, string> = {
  eq: "==",
  neq: "!=",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
};

/**
 * Deterministically render a structured SemanticBundle AST into Verdict `.vd` policy syntax.
 */
export function renderPolicyVd(bundle: SemanticBundle, script = false): string {
  for (const predicate of bundle.declarations.predicates) {
    if (predicate.argTypes.length < 1 || predicate.argTypes.length > 3)
      throw new Error(`Invalid .vd predicate arity for ${predicate.name}`);
  }
  const lines: string[] = [];
  if (script) lines.push(`@profile("${bundle.profile ?? "authorization"}")`);

  if (
    bundle.level === "physical-sql" ||
    (bundle.dataInvariants?.length && bundle.declarations.predicates.some((p) => p.acceptContext))
  ) {
    const dialect =
      (bundle.level === "deductive"
        ? bundle.renderedPolicyVd.includes('@database("sqlite")')
        : bundle.capabilities.includes("core-mapped-sqlite")) &&
      !bundle.capabilities.includes("core-mapped-pg")
        ? "sqlite"
        : "postgres";
    lines.push(`@database("${dialect}")`);
    lines.push("");
  }

  for (const inv of bundle.dataInvariants ?? []) {
    const rationale = inv.rationale ? "(" + renderStringLiteral(inv.rationale) + ")" : "";
    lines.push(
      "@data_invariant" +
        rationale +
        " " +
        (inv.label ? inv.label + ": " : "") +
        renderInvariantRule(inv) +
        ";",
    );
  }
  if (script) lines.push("@tag(#_program) {");
  for (const globalDecl of bundle.declarations.globals) {
    lines.push(`declare $${globalDecl.name}: ${renderVdType(globalDecl.typeName)};`);
  }
  if (bundle.declarations.globals.length > 0) lines.push("");

  const factPredicates = bundle.declarations.predicates.filter((p) => p.kind === "fact");
  const tableMap = new Map(bundle.physicalTables.map((t) => [t.tableName, t]));

  if (bundle.level === "physical-sql") {
    const mappedPredicates = new Set<string>();
    for (const mapping of bundle.declarations.tables) {
      mappedPredicates.add(mapping.predicate);
      const decl = factPredicates.find((p) => p.name === mapping.predicate);
      if (!decl) continue;
      lines.push(renderTableMapping(mapping, tableMap.get(mapping.tableName), decl.argTypes));
    }
    for (const pred of factPredicates) {
      if (pred.acceptContext) {
        lines.push(`@context declare ${pred.name}(${pred.argTypes.map(renderVdType).join(", ")});`);
      } else if (!mappedPredicates.has(pred.name)) {
        lines.push(`declare ${pred.name}(${pred.argTypes.map(renderVdType).join(", ")});`);
      }
    }
  } else {
    for (const pred of factPredicates) {
      lines.push(
        `${pred.acceptContext && bundle.dataInvariants?.length ? "@context " : ""}declare ${pred.name}(${pred.argTypes.map(renderVdType).join(", ")});`,
      );
    }
  }

  if (factPredicates.length > 0) lines.push("");

  if (script) {
    for (const fact of bundle.groundFacts)
      lines.push(`${fact.predicate}(${fact.terms.map(renderGroundValue).join(", ")});`);
  }
  const allRules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
  for (const rule of allRules) {
    lines.push(renderRule(rule));
  }

  if (script) lines.push("}");
  return `${lines.join("\n").trimEnd()}\n`;
}

function renderVdType(typeName: string): string {
  return typeName === "bool" ? "boolean" : typeName;
}

function renderStringLiteral(value: string): string {
  // Blood uses four hex digits for controls other than tab, newline and carriage return.
  return JSON.stringify(value).replace(/\\(?:\\|b|f)/g, (escape) =>
    escape === "\\b" ? "\\u0008" : escape === "\\f" ? "\\u000c" : escape,
  );
}

function renderColumnName(column: string): string {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(column) ? column : renderStringLiteral(column);
}

export function renderGroundValue(value: GroundValue): string {
  switch (value.kind) {
    case "bool":
      return value.value ? "true" : "false";
    case "int":
      return value.value;
    case "string":
      return renderStringLiteral(value.value);
    case "timestamptz":
      return renderStringLiteral(formatUtcTimestamptz(value.epochMicros));
    case "identity":
      return `${value.entityType}:${renderStringLiteral(value.id)}`;
  }
}

function renderTerm(term: RuleTerm, allowWildcard: boolean, canonical = false): string {
  switch (term.kind) {
    case "var":
      return term.name;
    case "global":
      return `$${term.name}`;
    case "const":
      if (
        canonical &&
        term.value.kind === "identity" &&
        /^(?:[a-zA-Z_]\w*|-?\d+)$/.test(term.value.id)
      )
        return term.value.entityType + ":" + term.value.id;
      return renderGroundValue(term.value);
    case "wildcard":
      if (!allowWildcard)
        throw new Error("Wildcard cannot be rendered outside predicate arguments");
      return term.typeName ? `_:${renderVdType(term.typeName)}` : "_";
  }
}

function renderAtom(predicate: string, terms: RuleTerm[], canonical = false): string {
  return `${predicate}(${terms.map((t) => renderTerm(t, true, canonical)).join(", ")})`;
}

function renderCondition(
  condition: ConditionAst,
  parentKind?: "and" | "or",
  canonical = false,
): string {
  switch (condition.kind) {
    case "atom":
      return renderAtom(condition.predicate, condition.terms, canonical);
    case "not":
      return `not ${renderAtom(condition.predicate, condition.terms, canonical)}`;
    case "cmp":
      return `${renderTerm(condition.left, false, canonical)} ${RULE_COMP_OPS[condition.op]} ${renderTerm(condition.right, false, canonical)}`;
    case "and": {
      if (condition.items.length === 0) return "true = true";
      const parts = condition.items.map((item) => renderCondition(item, "and"));
      return parts.join(" and ");
    }
    case "or": {
      if (condition.items.length === 0) return "true = false";
      const parts = condition.items.map((item) => renderCondition(item, "or"));
      const joined = parts.join(" or ");
      return parentKind === "and" && parts.length > 1 ? `(${joined})` : joined;
    }
  }
}

// Blood prints the parsed disjunction of conjunctions in source order.
function canonicalBranches(condition: ConditionAst): string[][] {
  if (condition.kind === "or") return condition.items.flatMap(canonicalBranches);
  if (condition.kind === "and")
    return condition.items.reduce<string[][]>(
      (arms, item) => {
        const suffixes = canonicalBranches(item);
        return arms.flatMap((arm) => suffixes.map((suffix) => [...arm, ...suffix]));
      },
      [[]],
    );
  return [[renderCondition(condition, undefined, true)]];
}

/** Render the canonical assumption text shared with proof citations. */
export function renderInvariantRule(inv: DataInvariantAst) {
  const conclusion = inv.conclusion.map((c) => renderCondition(c, undefined, true)).join(" and ");
  return (
    "assume " +
    (inv.negated ? "not " : "") +
    (inv.conclusion.length > 1 ? "(" + conclusion + ")" : conclusion) +
    (inv.premise
      ? " if " +
        canonicalBranches(inv.premise)
          .map((arm) => arm.join(" and "))
          .join(" or ")
      : "")
  );
}

export function renderRule(rule: RuleAst): string {
  const head = renderAtom(rule.head.predicate, rule.head.terms);
  const label = /^[a-zA-Z][a-zA-Z0-9_]*$/.test(rule.id) ? `${rule.id}: ` : "";
  if (!rule.body) return `${label}${head};`;
  return `${label}${head} if ${renderCondition(rule.body)};`;
}

function renderWhere(where: WhereAst, parentKind?: "and" | "or"): string {
  switch (where.kind) {
    case "is_null":
      return `${renderColumnName(where.column)} == null`;
    case "is_not_null":
      return `${renderColumnName(where.column)} != null`;
    case "cmp":
      return `${renderColumnName(where.column)} ${WHERE_COMP_OPS[where.op]} ${renderGroundValue(where.value)}`;
    case "and": {
      const parts = where.items.map((item) => renderWhere(item, "and"));
      return parts.join(" and ");
    }
    case "or": {
      const parts = where.items.map((item) => renderWhere(item, "or"));
      const joined = parts.join(" or ");
      return parentKind === "and" && parts.length > 1 ? `(${joined})` : joined;
    }
  }
}

function renderTableMapping(
  mapping: TableMappingDecl,
  table: SemanticBundle["physicalTables"][number] | undefined,
  argTypes: string[],
): string {
  const colTypes = new Map(table?.columns.map((c) => [c.name, c.sqlType]) ?? []);
  const columnArgs = mapping.columns.map(({ column, termType }) => {
    const physical = colTypes.get(column) ?? defaultSqlType(termType);
    return `${renderColumnName(column)}: ${renderStringLiteral(physical)}`;
  });
  const tableHeader =
    columnArgs.length > 0
      ? `@table(${renderStringLiteral(mapping.tableName)}, ${columnArgs.join(", ")})`
      : `@table(${renderStringLiteral(mapping.tableName)})`;
  const whereClause = mapping.where ? ` @where(${renderWhere(mapping.where)})` : "";
  return `${tableHeader}${whereClause} declare ${mapping.predicate}(${argTypes.map(renderVdType).join(", ")});`;
}

function defaultSqlType(termType: string): string {
  switch (termType) {
    case "int":
      return "bigint";
    case "bool":
      return "boolean";
    case "timestamptz":
      return "timestamptz";
    default:
      return "text";
  }
}

import type {
  CapabilityFlag,
  ConditionAst,
  GroundValue,
  RuleAst,
  RuleTerm,
  SemanticBundle,
  WhereAst,
} from "@useverdict/oracle";

/** Supported Level 1 execution backends in the TypeScript conformance worker. */
export type TsLevel1Backend = "sqlite-split" | "postgres-1to1";

/** Supported Level 2 execution backends in the TypeScript conformance worker. */
export type TsLevel2Backend = "postgres-mapped" | "sqlite-mapped";

/** All supported execution backends in the TypeScript conformance worker. */
export type TsBackend = TsLevel1Backend | TsLevel2Backend;

/** Result of checking whether a SemanticBundle is within `@useverdict/*@0.3.0-alpha.1` bounds. */
export type CapabilitySupportResult = {
  readonly supported: boolean;
  readonly reason?: string;
};

/**
 * Capability flags supported by `@useverdict/*@0.3.0-alpha.1` on Level 1 (`level === "deductive"`).
 *
 * - `core-deductive`: full Level 1 deductive rules, joins, cyclic/mutual recursion, `fact_only`
 *   negation, scalar comparisons, `$globals`, `@context`, and `allow`/`deny` precedence.
 * - `int64-full`: signed 64-bit integer literals and bindings via `bigint` / `@useverdict/values`.
 * - `correlated`: `client.sql.isAuthorized(..., { correlated: true })` on `postgres-1to1`
 *   (and equivalent engine evaluation on `sqlite-split`, which lacks `client.sql`).
 *
 * Not supported in `@useverdict/*@0.3.0-alpha.1`:
 * - `timestamptz` scalar declarations, literals, and comparisons.
 * - 0-arity or >3-arity predicates (`@useverdict/language` and `@useverdict/engine` require 1..3 args).
 * - Negation of derived predicates under the `authorization` profile (`fact_only` negation).
 */
export const TS_LEVEL1_SUPPORTED_CAPABILITIES: readonly CapabilityFlag[] = Object.freeze([
  "core-deductive",
  "correlated",
  "int64-full",
]);

/**
 * Capability flags supported by `@useverdict/*@0.3.0-alpha.1` on Level 2 (`level === "physical-sql"`).
 *
 * - `core-mapped-pg`: mapped `@database("postgres")` policies via `@useverdict/postgres`.
 * - `core-mapped-sqlite`: mapped `@database("sqlite")` policies via `@useverdict/sqlite`.
 * - PostgreSQL epoch timestamp columns (`timestamptz:s` and `timestamptz:ms`) mapped to logical int.
 * - `correlated` and `int64-full`: same support as Level 1.
 *
 * Not supported in `@useverdict/*@0.3.0-alpha.1`:
 * - Logical `timestamptz` values, bare `"timestamptz"` mappings, and SQLite timestamp mappings.
 * - 0-arity or >3-arity predicates.
 * - Negation of derived predicates under the `authorization` profile (`fact_only` negation).
 */
export const TS_LEVEL2_SUPPORTED_CAPABILITIES: readonly CapabilityFlag[] = Object.freeze([
  "core-mapped-pg",
  "core-mapped-sqlite",
  "correlated",
  "int64-full",
]);

/**
 * Check whether a SemanticBundle falls within the declared Level 1 capability bounds of
 * released `@useverdict/*@0.3.0-alpha.1`.
 *
 * This predicate filters only explicit, documented language/runtime surface bounds (such as
 * `timestamptz`, 0-arity predicates, or derived negation under `fact_only`) and never filters
 * out valid Level 1 deductive programs.
 */
export function isLevel1SupportedByTs(
  bundle: SemanticBundle,
  _backend?: TsLevel1Backend,
): CapabilitySupportResult {
  if (bundle.level !== "deductive") {
    return {
      supported: false,
      reason: `Level 1 worker supports only level === "deductive" (got "${bundle.level}")`,
    };
  }

  return checkCommonTsSurfaceBounds(bundle);
}

/** Alias matching workspace campaign filter naming. */
export const isBundleSupportedByTsLevel1 = isLevel1SupportedByTs;

/**
 * Check whether a SemanticBundle falls within the declared Level 2 (`level === "physical-sql"`)
 * capability bounds of released `@useverdict/postgres@0.3.0-alpha.1` or
 * `@useverdict/sqlite@0.3.0-alpha.1`.
 *
 * Filters only explicit, documented `0.3.0-alpha.1` surface limits (level, dialect mismatch,
 * `timestamptz` logical terms or unsupported timestamp mappings, predicate arity outside `1..3`,
 * derived negation under `fact_only`, and undefined rule-body predicates). Never masks runtime or
 * SQL compiler bugs.
 */
export function isLevel2SupportedByTs(
  bundle: SemanticBundle,
  backend: TsLevel2Backend,
): CapabilitySupportResult {
  if (bundle.level !== "physical-sql") {
    return {
      supported: false,
      reason: `Level 2 worker supports only level === "physical-sql" (got "${bundle.level}")`,
    };
  }

  const isPg = bundle.capabilities.includes("core-mapped-pg");
  const isSqlite = bundle.capabilities.includes("core-mapped-sqlite");

  if (backend === "postgres-mapped") {
    if (!isPg || isSqlite) {
      return {
        supported: false,
        reason: `postgres-mapped requires core-mapped-pg without core-mapped-sqlite (capabilities: ${bundle.capabilities.join(", ")})`,
      };
    }
  } else {
    if (!isSqlite || isPg) {
      return {
        supported: false,
        reason: `sqlite-mapped requires core-mapped-sqlite without core-mapped-pg (capabilities: ${bundle.capabilities.join(", ")})`,
      };
    }
  }

  const mappedTimestamptz = findMappedTimestamptzColumn(bundle, backend);
  if (mappedTimestamptz !== undefined) {
    return {
      supported: false,
      reason: `@useverdict/*@0.3.0-alpha.1 does not support mapped timestamptz column "${mappedTimestamptz}"`,
    };
  }

  return checkCommonTsSurfaceBounds(bundle);
}

/** Alias matching workspace campaign filter naming. */
export const isBundleSupportedByTsLevel2 = isLevel2SupportedByTs;

function checkCommonTsSurfaceBounds(bundle: SemanticBundle): CapabilitySupportResult {
  if (bundle.capabilities.includes("timestamptz") || bundleUsesTimestamptz(bundle)) {
    return {
      supported: false,
      reason: "@useverdict/*@0.3.0-alpha.1 does not support timestamptz declarations or values",
    };
  }

  const badArity = findUnsupportedArity(bundle);
  if (badArity !== undefined) {
    return {
      supported: false,
      reason: `@useverdict/*@0.3.0-alpha.1 requires predicate arity in 1..3 (${badArity})`,
    };
  }

  const derivedNegation = findDerivedNegation(bundle);
  if (derivedNegation !== undefined) {
    return {
      supported: false,
      reason: `@useverdict/*@0.3.0-alpha.1 authorization profile enforces fact_only negation (negated derived predicate "${derivedNegation}")`,
    };
  }

  const undefinedPred = findUndefinedRuleBodyPredicate(bundle);
  if (undefinedPred !== undefined) {
    return {
      supported: false,
      reason: `@useverdict/language@0.3.0-alpha.1 requires every predicate referenced in a rule body to be declared as a fact or defined by a rule (undefined: "${undefinedPred}")`,
    };
  }

  return { supported: true };
}

function isTimestamptzSqlType(sqlType: string): boolean {
  return sqlType === "timestamptz" || sqlType === "timestamptz:s" || sqlType === "timestamptz:ms";
}

function findMappedTimestamptzColumn(
  bundle: SemanticBundle,
  backend: TsLevel2Backend,
): string | undefined {
  const tableByName = new Map(bundle.physicalTables.map((t) => [t.tableName, t]));
  for (const mapping of bundle.declarations.tables) {
    const table = tableByName.get(mapping.tableName);
    const colTypes = new Map(table?.columns.map((c) => [c.name, c.sqlType]) ?? []);
    for (const col of mapping.columns) {
      const sqlType = colTypes.get(col.column);
      if (
        col.termType === "timestamptz" ||
        (sqlType !== undefined &&
          isTimestamptzSqlType(sqlType) &&
          !(
            backend === "postgres-mapped" &&
            col.termType === "int" &&
            (sqlType === "timestamptz:s" || sqlType === "timestamptz:ms")
          ))
      ) {
        return `${mapping.tableName}.${col.column} (${sqlType ?? col.termType})`;
      }
    }
    if (mapping.where && whereUsesTimestamptz(mapping.where)) {
      return `${mapping.tableName} @where`;
    }
  }
  return undefined;
}

function whereUsesTimestamptz(where: WhereAst): boolean {
  switch (where.kind) {
    case "is_null":
    case "is_not_null":
      return false;
    case "cmp":
      return isTimestamptzValue(where.value);
    case "and":
    case "or":
      return where.items.some(whereUsesTimestamptz);
  }
}

function isTimestamptzValue(value: GroundValue): boolean {
  return value.kind === "timestamptz";
}

function termUsesTimestamptz(term: RuleTerm): boolean {
  switch (term.kind) {
    case "var":
    case "global":
      return term.typeName === "timestamptz";
    case "wildcard":
      return term.typeName === "timestamptz";
    case "const":
      return isTimestamptzValue(term.value);
  }
}

function conditionUsesTimestamptz(condition: ConditionAst): boolean {
  switch (condition.kind) {
    case "atom":
    case "not":
      return condition.terms.some(termUsesTimestamptz);
    case "cmp":
      return termUsesTimestamptz(condition.left) || termUsesTimestamptz(condition.right);
    case "and":
    case "or":
      return condition.items.some(conditionUsesTimestamptz);
  }
}

function bundleUsesTimestamptz(bundle: SemanticBundle): boolean {
  if (bundle.declarations.globals.some((g) => g.typeName === "timestamptz")) return true;
  if (bundle.declarations.predicates.some((p) => p.argTypes.includes("timestamptz"))) return true;
  const allRules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
  for (const rule of allRules) {
    if (rule.head.terms.some(termUsesTimestamptz)) return true;
    if (rule.body && conditionUsesTimestamptz(rule.body)) return true;
  }
  if (bundle.groundFacts.some((f) => f.terms.some(isTimestamptzValue))) return true;
  for (const req of bundle.requests) {
    if (Object.values(req.runtimeBindings).some(isTimestamptzValue)) return true;
    if (req.contextFacts.some((f) => f.terms.some(isTimestamptzValue))) return true;
    for (const op of req.operations) {
      switch (op.kind) {
        case "authorize":
          if (isTimestamptzValue(op.actor) || isTimestamptzValue(op.resource)) return true;
          break;
        case "enumerate":
          if (isTimestamptzValue(op.actor) || op.resourceType === "timestamptz") return true;
          break;
        case "filter":
          if (isTimestamptzValue(op.actor) || op.candidates.some(isTimestamptzValue)) return true;
          break;
        case "sql.exists":
          if (isTimestamptzValue(op.actor) || op.candidateDomain.some(isTimestamptzValue))
            return true;
          break;
        case "sql.enumerate":
          if (
            isTimestamptzValue(op.actor) ||
            op.resourceType === "timestamptz" ||
            op.candidateDomain.some(isTimestamptzValue)
          ) {
            return true;
          }
          break;
        case "query":
          for (const arg of op.args) {
            if ("bound" in arg && isTimestamptzValue(arg.bound)) return true;
            if ("free" in arg && arg.typeName === "timestamptz") return true;
          }
          break;
      }
    }
  }
  return false;
}

function badArityCount(arity: number): boolean {
  return arity < 1 || arity > 3;
}

function findConditionBadArity(condition: ConditionAst): string | undefined {
  switch (condition.kind) {
    case "atom":
    case "not":
      if (badArityCount(condition.terms.length)) {
        return `${condition.predicate}/${condition.terms.length}`;
      }
      return undefined;
    case "cmp":
      return undefined;
    case "and":
    case "or":
      for (const item of condition.items) {
        const found = findConditionBadArity(item);
        if (found !== undefined) return found;
      }
      return undefined;
  }
}

function findUnsupportedArity(bundle: SemanticBundle): string | undefined {
  for (const pred of bundle.declarations.predicates) {
    if (badArityCount(pred.argTypes.length)) return `${pred.name}/${pred.argTypes.length}`;
  }
  const allRules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
  for (const rule of allRules) {
    if (badArityCount(rule.head.terms.length)) {
      return `${rule.head.predicate}/${rule.head.terms.length}`;
    }
    if (rule.body) {
      const found = findConditionBadArity(rule.body);
      if (found !== undefined) return found;
    }
  }
  for (const fact of bundle.groundFacts) {
    if (badArityCount(fact.terms.length)) return `${fact.predicate}/${fact.terms.length}`;
  }
  for (const req of bundle.requests) {
    for (const fact of req.contextFacts) {
      if (badArityCount(fact.terms.length)) return `${fact.predicate}/${fact.terms.length}`;
    }
    for (const op of req.operations) {
      if (op.kind === "query" && badArityCount(op.args.length)) {
        return `${op.predicate}/${op.args.length}`;
      }
    }
  }
  return undefined;
}

function findNegatedPredicate(
  condition: ConditionAst,
  derivedNames: ReadonlySet<string>,
): string | undefined {
  switch (condition.kind) {
    case "not":
      return derivedNames.has(condition.predicate) ? condition.predicate : undefined;
    case "and":
    case "or":
      for (const item of condition.items) {
        const found = findNegatedPredicate(item, derivedNames);
        if (found !== undefined) return found;
      }
      return undefined;
    case "atom":
    case "cmp":
      return undefined;
  }
}

function findDerivedNegation(bundle: SemanticBundle): string | undefined {
  const allRules: RuleAst[] = [
    ...bundle.rules.helpers,
    ...bundle.rules.allows,
    ...bundle.rules.denies,
  ];
  const derivedNames = new Set<string>(
    bundle.declarations.predicates.filter((p) => p.kind === "derived").map((p) => p.name),
  );
  for (const rule of allRules) {
    derivedNames.add(rule.head.predicate);
  }
  for (const rule of allRules) {
    if (!rule.body) continue;
    const found = findNegatedPredicate(rule.body, derivedNames);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findUndefinedInCondition(
  condition: ConditionAst,
  defined: ReadonlySet<string>,
): string | undefined {
  switch (condition.kind) {
    case "atom":
    case "not": {
      const key = `${condition.predicate}/${condition.terms.length}`;
      return defined.has(key) ? undefined : key;
    }
    case "and":
    case "or":
      for (const item of condition.items) {
        const found = findUndefinedInCondition(item, defined);
        if (found !== undefined) return found;
      }
      return undefined;
    case "cmp":
      return undefined;
  }
}

function findUndefinedRuleBodyPredicate(bundle: SemanticBundle): string | undefined {
  const allRules: RuleAst[] = [
    ...bundle.rules.helpers,
    ...bundle.rules.allows,
    ...bundle.rules.denies,
  ];
  const defined = new Set<string>(
    bundle.declarations.predicates
      .filter((p) => p.kind === "fact")
      .map((p) => `${p.name}/${p.argTypes.length}`),
  );
  for (const rule of allRules) {
    defined.add(`${rule.head.predicate}/${rule.head.terms.length}`);
  }
  for (const rule of allRules) {
    if (!rule.body) continue;
    const found = findUndefinedInCondition(rule.body, defined);
    if (found !== undefined) return found;
  }
  return undefined;
}

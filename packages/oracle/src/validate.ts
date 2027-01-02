import { branches, ready } from "./conditions.js";
import { valueType } from "./canonical.js";
import type {
  ConditionAst,
  GroundValue,
  RuleAst,
  RuleTerm,
  SemanticBundle,
  WhereAst,
} from "./types.js";

function requireValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isObject(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function int64(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /^(?:0|-?[1-9][0-9]*)$/.test(value) &&
    BigInt(value) >= -(2n ** 63n) &&
    BigInt(value) < 2n ** 63n
  );
}

export function validateValue(value: GroundValue): void {
  requireValid(isObject(value), "Invalid ground value");
  switch (value.kind) {
    case "identity":
      requireValid(
        typeof value.entityType === "string" && typeof value.id === "string",
        "Invalid identity",
      );
      break;
    case "string":
      requireValid(typeof value.value === "string", "Invalid string");
      break;
    case "bool":
      requireValid(typeof value.value === "boolean", "Invalid boolean");
      break;
    case "int":
      requireValid(int64(value.value), "Invalid int64");
      break;
    case "timestamptz":
      requireValid(int64(value.epochMicros) && typeof value.iso === "string", "Invalid timestamp");
      break;
    default:
      throw new Error("Unknown ground value kind");
  }
}

function dependencies(
  condition: ConditionAst | undefined,
): { predicate: string; negative: boolean }[] {
  if (!condition) return [];
  switch (condition.kind) {
    case "atom":
    case "not":
      return [{ predicate: condition.predicate, negative: condition.kind === "not" }];
    case "and":
    case "or":
      return condition.items.flatMap(dependencies);
    case "cmp":
      return [];
    default:
      throw new Error("Unknown condition kind");
  }
}

/** Compute minimal predicate strata and reject cycles containing a negative edge. */
export function strataFor(rules: RuleAst[]): Map<string, number> {
  const strata = new Map<string, number>();
  const edges = rules.flatMap((rule) => {
    strata.set(rule.head.predicate, 0);
    return dependencies(rule.body).map((dep) => ({ head: rule.head.predicate, ...dep }));
  });
  for (const edge of edges) if (!strata.has(edge.predicate)) strata.set(edge.predicate, 0);
  for (let i = 0; i <= strata.size; i++) {
    let changed = false;
    for (const edge of edges) {
      const minimum = strata.get(edge.predicate)! + Number(edge.negative);
      if (strata.get(edge.head)! < minimum) {
        strata.set(edge.head, minimum);
        changed = true;
      }
    }
    if (!changed) return strata;
  }
  throw new Error("Unstratified negation");
}

/** Reject malformed bundles and invalid references before evaluating requests. */
export function validateSemanticBundle(input: unknown): asserts input is SemanticBundle {
  const bundle = input as SemanticBundle;
  const general = bundle?.profile === "general";
  requireValid(
    general || bundle?.profile === undefined || bundle.profile === "authorization",
    "Invalid profile",
  );
  requireValid(
    bundle?.negation === undefined || ["fact_only", "stratified"].includes(bundle.negation),
    "Invalid negation",
  );
  requireValid(
    isObject(bundle) &&
      bundle.version === 1 &&
      typeof bundle.seed === "string" &&
      ["deductive", "physical-sql"].includes(bundle.level),
    "Invalid bundle header",
  );
  requireValid(
    Array.isArray(bundle.capabilities) &&
      bundle.capabilities.every((flag) =>
        [
          "core-deductive",
          "core-mapped-pg",
          "core-mapped-sqlite",
          "pg-stdsql",
          "aot-specialized",
          "aot-shared",
          "sql-inline",
          "correlated",
          "timestamptz",
          "int64-full",
        ].includes(flag),
      ),
    "Invalid capabilities",
  );
  requireValid(typeof bundle.renderedPolicyVd === "string", "Invalid rendered policy");
  requireValid(isObject(bundle.declarations), "Invalid declarations");
  const { entities, predicates, globals, tables } = bundle.declarations;
  requireValid(
    Array.isArray(entities) && entities.every((entity) => typeof entity === "string"),
    "Invalid entities",
  );
  requireValid(Array.isArray(predicates) && predicates.every(isObject), "Invalid predicates");
  requireValid(Array.isArray(globals) && globals.every(isObject), "Invalid globals");
  requireValid(Array.isArray(tables) && tables.every(isObject), "Invalid table mappings");
  requireValid(Array.isArray(bundle.groundFacts), "Invalid ground facts");
  requireValid(Array.isArray(bundle.physicalTables), "Invalid physical tables");
  requireValid(Array.isArray(bundle.requests), "Invalid requests");
  if (bundle.level === "deductive") {
    requireValid(
      tables.length === 0 && bundle.physicalTables.length === 0,
      "Invalid deductive bundle",
    );
  } else {
    requireValid(bundle.groundFacts.length === 0, "Invalid physical-sql bundle");
  }
  const types = new Set(["string", "int", "bool", "timestamptz", ...entities]);
  const pred = new Map(predicates.map((p) => [p.name, p]));
  const globalTypes = new Map(globals.map((g) => [g.name, g.typeName]));
  requireValid(
    pred.size === predicates.length && globalTypes.size === globals.length,
    "Duplicate declaration",
  );
  for (const p of predicates) {
    requireValid(
      general ||
        (p.name !== "allow" && p.name !== "deny") ||
        (Array.isArray(p.argTypes) && p.argTypes.length !== 3),
      "Reserved authorization predicate",
    );
    requireValid(
      typeof p.name === "string" &&
        ["fact", "derived"].includes(p.kind) &&
        Array.isArray(p.argTypes) &&
        p.argTypes.every((t) => types.has(t)) &&
        (p.acceptContext === undefined || typeof p.acceptContext === "boolean"),
      "Invalid predicate declaration",
    );
  }
  for (const g of globals)
    requireValid(typeof g.name === "string" && types.has(g.typeName), "Invalid global declaration");
  const variableTypes = new Map<string, string>();
  const checkTerm = (term: RuleTerm): string | undefined => {
    requireValid(isObject(term), "Invalid rule term");
    switch (term.kind) {
      case "const":
        validateValue(term.value);
        return valueType(term.value);
      case "global":
        requireValid(
          typeof term.name === "string" &&
            typeof term.typeName === "string" &&
            globalTypes.get(term.name) === term.typeName,
          "Invalid global reference",
        );
        return term.typeName;
      case "var":
        requireValid(typeof term.name === "string" && types.has(term.typeName), "Invalid variable");
        requireValid(
          !variableTypes.has(term.name) || variableTypes.get(term.name) === term.typeName,
          "Conflicting variable type",
        );
        variableTypes.set(term.name, term.typeName);
        return term.typeName;
      case "wildcard":
        requireValid(term.typeName === undefined || types.has(term.typeName), "Invalid wildcard");
        return term.typeName;
      default:
        throw new Error("Unknown term kind");
    }
  };
  const checkAtom = (predicate: string, terms: RuleTerm[]) => {
    requireValid(typeof predicate === "string" && Array.isArray(terms), "Invalid atom");
    const actual = terms.map(checkTerm);
    if (!general && (predicate === "allow" || predicate === "deny") && !pred.has(predicate)) {
      requireValid(
        actual.length === 3 &&
          actual[1] === "string" &&
          entities.includes(actual[0]!) &&
          entities.includes(actual[2]!),
        "Invalid authorization atom",
      );
    } else {
      const declaration = pred.get(predicate);
      requireValid(
        declaration &&
          actual.length === declaration.argTypes.length &&
          actual.every((type, i) => type === undefined || type === declaration.argTypes[i]),
        "Invalid predicate reference",
      );
    }
  };
  const checkOp = (op: string) =>
    requireValid(["eq", "neq", "lt", "lte", "gt", "gte"].includes(op), "Invalid comparison");
  const checkCondition = (condition: ConditionAst): void => {
    requireValid(isObject(condition), "Invalid condition");
    switch (condition.kind) {
      case "atom":
      case "not":
        checkAtom(condition.predicate, condition.terms);
        break;
      case "cmp": {
        checkOp(condition.op);
        const left = checkTerm(condition.left);
        const right = checkTerm(condition.right);
        requireValid(left !== undefined && left === right, "Comparison operand types must match");
        if (condition.op !== "eq" && condition.op !== "neq") {
          requireValid(
            ["int", "timestamptz", "string"].includes(left),
            "Invalid ordering comparison type",
          );
        }
        break;
      }
      case "and":
      case "or":
        requireValid(Array.isArray(condition.items), "Invalid condition items");
        condition.items.forEach(checkCondition);
        break;
      default:
        throw new Error("Unknown condition");
    }
  };
  function checkSafety(body: ConditionAst | undefined, required: RuleTerm[]) {
    for (const branch of branches(body)) {
      const boundNames = new Set<string>();
      const bound = (term: RuleTerm) =>
        term.kind === "const" ||
        term.kind === "global" ||
        (term.kind === "var" && boundNames.has(term.name));
      const pending = [...branch];
      while (pending.length) {
        const index = pending.findIndex((item) => ready(item, bound));
        requireValid(index >= 0, "Unsafe rule body");
        const item = pending.splice(index, 1)[0]!;
        const terms =
          item.kind === "atom"
            ? item.terms
            : item.kind === "cmp" && item.op === "eq"
              ? [item.left, item.right]
              : [];
        for (const term of terms) if (term.kind === "var") boundNames.add(term.name);
      }
      requireValid(
        required.every((t) => t.kind === "wildcard" || bound(t)),
        "Unsafe rule head",
      );
    }
  }
  requireValid(
    isObject(bundle.rules) &&
      Object.keys(bundle.rules).length === 3 &&
      ["helpers", "allows", "denies"].every((group) => Object.hasOwn(bundle.rules, group)),
    "Invalid rule groups",
  );
  for (const [group, rules] of Object.entries(bundle.rules)) {
    requireValid(
      ["helpers", "allows", "denies"].includes(group) && Array.isArray(rules),
      "Invalid rule group",
    );
    for (const rule of rules as RuleAst[]) {
      variableTypes.clear();
      requireValid(
        isObject(rule) &&
          typeof rule.id === "string" &&
          isObject(rule.head) &&
          Array.isArray(rule.head.terms) &&
          rule.head.terms.every((t) => isObject(t) && t.kind !== "wildcard"),
        "Invalid rule head",
      );
      requireValid(
        group === "helpers"
          ? pred.has(rule.head.predicate) &&
              (general || pred.get(rule.head.predicate)?.kind === "derived")
          : rule.head.predicate === (group === "allows" ? "allow" : "deny"),
        "Invalid rule head predicate",
      );
      checkAtom(rule.head.predicate, rule.head.terms);
      if (rule.body !== undefined) checkCondition(rule.body);
      checkSafety(rule.body, rule.head.terms);
    }
  }
  const allRules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
  const ids = new Set<string>();
  if (bundle.dataInvariants !== undefined)
    requireValid(Array.isArray(bundle.dataInvariants), "Invalid invariants");
  for (const inv of bundle.dataInvariants ?? []) {
    requireValid(
      isObject(inv) &&
        typeof inv.id === "string" &&
        inv.id.length > 0 &&
        !ids.has(inv.id) &&
        (inv.label === undefined ? /^#assume_[1-9]\d*$/.test(inv.id) : inv.label === inv.id) &&
        typeof inv.rule === "string" &&
        inv.rule.startsWith("assume ") &&
        (inv.rationale === undefined ||
          (typeof inv.rationale === "string" && inv.rationale.length > 0)),
      "Invalid invariant metadata",
    );
    ids.add(inv.id);
    requireValid(
      typeof inv.negated === "boolean" &&
        Array.isArray(inv.conclusion) &&
        inv.conclusion.length > 0 &&
        (inv.negated || (inv.conclusion.length === 1 && inv.premise !== undefined)) &&
        inv.conclusion.every((c) => c?.kind === "atom" || c?.kind === "cmp"),
      "Invalid invariant conclusion",
    );
    variableTypes.clear();
    const conclusion: ConditionAst = { kind: "and", items: inv.conclusion };
    const body: ConditionAst = {
      kind: "and",
      items: inv.premise === undefined ? [conclusion] : [conclusion, inv.premise],
    };
    checkCondition(body);
    for (const { predicate } of dependencies(body))
      requireValid(
        pred.get(predicate)?.kind === "fact" &&
          !allRules.some((r) => r.head.predicate === predicate) &&
          (general || !["allow", "deny", "authorize"].includes(predicate)),
        "Invariant requires a pure base fact",
      );
    for (const branch of branches(body))
      for (const item of branch)
        requireValid(
          (item.kind === "cmp" ? [item.left, item.right] : item.terms).every(
            (t) => t.kind !== "global",
          ),
          "Global in invariant",
        );
    checkSafety(
      inv.premise ?? conclusion,
      inv.conclusion.flatMap((c) =>
        c.kind === "atom" ? c.terms : c.kind === "cmp" ? [c.left, c.right] : [],
      ),
    );
  }
  if (!general) {
    for (const rule of allRules)
      for (const { predicate } of dependencies(rule.body))
        requireValid(
          !["allow", "deny", "authorize"].includes(predicate),
          "Authorization terminal in rule body",
        );
  }
  strataFor(allRules);
  if (!general && bundle.negation === "fact_only") {
    const derived = new Set(allRules.map((r) => r.head.predicate));
    for (const rule of allRules)
      for (const item of branches(rule.body).flat())
        if (item.kind === "not")
          requireValid(!derived.has(item.predicate), "Expected fact-only negation");
  }
  const checkFact = (fact: SemanticBundle["groundFacts"][number], context: boolean) => {
    requireValid(isObject(fact) && Array.isArray(fact.terms), "Invalid fact");
    const declaration = pred.get(fact.relation ?? fact.predicate);
    requireValid(
      declaration?.kind === "fact" && (!context || declaration.acceptContext === true),
      "Invalid fact predicate",
    );
    checkAtom(
      fact.relation ?? fact.predicate,
      fact.terms.map((value) => ({ kind: "const", value })),
    );
  };
  bundle.groundFacts.forEach((fact) => checkFact(fact, false));
  const checkWhere = (where: WhereAst, columns: Set<string>): void => {
    requireValid(isObject(where), "Invalid where condition");
    switch (where.kind) {
      case "and":
      case "or":
        requireValid(Array.isArray(where.items), "Invalid where items");
        where.items.forEach((item) => checkWhere(item, columns));
        break;
      case "cmp":
        checkOp(where.op);
        validateValue(where.value);
        requireValid(columns.has(where.column), "Unknown where column");
        break;
      case "is_null":
      case "is_not_null":
        requireValid(columns.has(where.column), "Unknown where column");
        break;
      default:
        throw new Error("Unknown where condition");
    }
  };
  const tableNames = new Set<string>();
  for (const table of bundle.physicalTables) {
    requireValid(
      isObject(table) &&
        typeof table.tableName === "string" &&
        Array.isArray(table.columns) &&
        Array.isArray(table.rows),
      "Invalid table",
    );
    requireValid(!tableNames.has(table.tableName), "Duplicate table name");
    tableNames.add(table.tableName);
    for (const column of table.columns)
      requireValid(
        isObject(column) &&
          typeof column.name === "string" &&
          typeof column.sqlType === "string" &&
          typeof column.nullable === "boolean",
        "Invalid column",
      );
    if (table.indexes !== undefined) {
      const columns = new Set(table.columns.map((column) => column.name));
      requireValid(
        Array.isArray(table.indexes) &&
          table.indexes.every(
            (index) =>
              isObject(index) &&
              typeof index.name === "string" &&
              index.name.length > 0 &&
              index.method === "btree" &&
              Array.isArray(index.columns) &&
              index.columns.length > 0 &&
              index.columns.every((column) => columns.has(column)),
          ),
        "Invalid physical index",
      );
    }
    for (const row of table.rows) {
      requireValid(isObject(row), "Invalid table row");
      for (const [, cell] of Object.entries(row)) if (cell !== null) validateValue(cell);
    }
  }
  for (const mapping of tables) {
    const declaration = pred.get(mapping.predicate);
    requireValid(
      declaration?.kind === "fact" &&
        typeof mapping.tableName === "string" &&
        Array.isArray(mapping.columns) &&
        mapping.columns.length === declaration.argTypes.length &&
        mapping.columns.every(
          (c, i) =>
            isObject(c) && typeof c.column === "string" && c.termType === declaration.argTypes[i],
        ),
      "Invalid table mapping",
    );
    const table = bundle.physicalTables.find((t) => t.tableName === mapping.tableName);
    requireValid(table, "Unknown mapped table");
    const columns = new Set(table.columns.map((c) => c.name));
    requireValid(
      mapping.columns.every((c) => columns.has(c.column)),
      "Unknown mapped column",
    );
    for (const mapped of mapping.columns) {
      const physical = table.columns.find((c) => c.name === mapped.column)!.sqlType;
      const entity = entities.includes(mapped.termType);
      if (entity || mapped.termType === "string")
        requireValid(["text", "varchar", "uuid"].includes(physical), "Invalid physical type");
      if (mapped.termType === "int")
        requireValid(
          ["integer", "bigint", "timestamptz:s", "timestamptz:ms"].includes(physical),
          "Invalid physical type",
        );
      if (entity)
        for (const row of table.rows) {
          const cell = Object.hasOwn(row, mapped.column) ? row[mapped.column] : null;
          requireValid(
            cell == null || cell.kind === "string" || cell.kind === "identity",
            "Invalid entity cell",
          );
        }
    }
    if (mapping.where !== undefined) checkWhere(mapping.where, columns);
  }
  for (const request of bundle.requests) {
    requireValid(isObject(request) && typeof request.id === "string", "Invalid request ID");
    requireValid(isObject(request.runtimeBindings), "Invalid runtime bindings");
    requireValid(Array.isArray(request.contextFacts), "Invalid context facts");
    requireValid(Array.isArray(request.operations), "Invalid operations");
    for (const [name, value] of Object.entries(request.runtimeBindings)) {
      validateValue(value);
      requireValid(globalTypes.get(name) === valueType(value), "Invalid runtime binding");
    }

    for (const rule of reachableRules(bundle, request)) {
      const terms = [
        ...rule.head.terms,
        ...branches(rule.body)
          .flat(2)
          .flatMap((item) => (item.kind === "cmp" ? [item.left, item.right] : item.terms)),
      ];
      for (const term of terms)
        if (term.kind === "global")
          requireValid(Object.hasOwn(request.runtimeBindings, term.name), "Missing global binding");
    }
    request.contextFacts.forEach((fact) => checkFact(fact, true));
    for (const operation of request.operations) {
      requireValid(isObject(operation) && typeof operation.id === "string", "Invalid operation ID");
      if (operation.kind === "prove") {
        const declaration = pred.get(operation.relation ?? operation.predicate);
        if (!general && operation.predicate === "authorize" && !declaration) {
          requireValid(
            Array.isArray(operation.terms) &&
              operation.terms.length === 3 &&
              operation.terms[1]?.kind === "string" &&
              operation.terms[0]?.kind === "identity" &&
              operation.terms[2]?.kind === "identity",
            "Invalid authorization proof goal",
          );
          checkAtom(
            "allow",
            operation.terms.map((value) => ({ kind: "const", value })),
          );
          continue;
        }
        requireValid(
          declaration &&
            Array.isArray(operation.terms) &&
            declaration.argTypes.length === operation.terms.length,
          "Invalid proof goal",
        );
        operation.terms.forEach((value, i) => {
          validateValue(value);
          requireValid(valueType(value) === declaration.argTypes[i], "Invalid proof goal type");
        });
        continue;
      }
      if (operation.kind === "query") {
        const declaration = pred.get(operation.relation ?? operation.predicate);
        requireValid(
          declaration &&
            Array.isArray(operation.args) &&
            operation.args.length === declaration.argTypes.length,
          "Invalid query predicate",
        );
        operation.args.forEach((arg, i) => {
          requireValid(
            isObject(arg) && Object.hasOwn(arg, "bound") !== Object.hasOwn(arg, "free"),
            "Invalid query argument",
          );
          if ("bound" in arg) {
            validateValue(arg.bound);
            requireValid(
              valueType(arg.bound) === declaration.argTypes[i],
              "Invalid bound query type",
            );
          } else
            requireValid(
              typeof arg.free === "string" &&
                (arg.typeName === undefined || arg.typeName === declaration.argTypes[i]),
              "Invalid query variable",
            );
        });
        continue;
      }
      requireValid(typeof operation.action === "string", "Invalid action");
      validateValue(operation.actor);
      switch (operation.kind) {
        case "authorize":
          validateValue(operation.resource);
          break;
        case "enumerate":
          requireValid(entities.includes(operation.resourceType), "Invalid resource type");
          break;
        case "filter":
          requireValid(Array.isArray(operation.candidates), "Invalid candidates");
          operation.candidates.forEach(validateValue);
          break;
        case "sql.exists":
          requireValid(
            (operation.mode === undefined) === (operation.pairs === undefined),
            "Invalid paired mode",
          );
          if (operation.pairs !== undefined) {
            requireValid(
              Array.isArray(operation.pairs) &&
                operation.pairs.every((pair) => Array.isArray(pair) && pair.length === 2),
              "Invalid correlation pairs",
            );
            for (const pair of operation.pairs) pair.forEach(validateValue);
            requireValid(
              typeof operation.actorColumn === "string" &&
                typeof operation.resourceColumn === "string" &&
                operation.actorColumn !== operation.resourceColumn &&
                operation.actorColumn &&
                operation.resourceColumn,
              "Invalid correlation columns",
            );
          }
          if (operation.fragments !== undefined)
            requireValid(
              operation.pairs &&
                Array.isArray(operation.fragments) &&
                operation.fragments.length === 2 &&
                operation.fragments.every(
                  (fragment) => isObject(fragment) && typeof fragment.action === "string",
                ),
              "Invalid fragments",
            );
          if (operation.mode !== undefined)
            requireValid(
              operation.mode === (operation.correlated ? "correlated" : "semi-join"),
              "Invalid correlation mode",
            );
          if (operation.traversal !== undefined)
            requireValid(["actor", "resource"].includes(operation.traversal), "Invalid traversal");
          requireValid(typeof operation.correlated === "boolean", "Invalid correlated flag");
          requireValid(Array.isArray(operation.candidateDomain), "Invalid candidate domain");
          operation.candidateDomain.forEach(validateValue);
          break;
        case "sql.enumerate":
          requireValid(entities.includes(operation.resourceType), "Invalid resource type");
          requireValid(Array.isArray(operation.candidateDomain), "Invalid candidate domain");
          operation.candidateDomain.forEach(validateValue);
          break;
        default:
          throw new Error("Unknown operation");
      }
    }
  }
}

/** Follow positive and negative dependencies, including both authorization decisions. */
export function synthesizesAuthorize(bundle: SemanticBundle) {
  return (
    bundle.profile !== "general" &&
    !bundle.declarations.predicates.some((d) => d.name === "authorize")
  );
}

export function reachableRules(
  bundle: SemanticBundle,
  request: SemanticBundle["requests"][number],
) {
  const rules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
  const needed = new Set<string>();
  for (const op of request.operations) {
    if (
      op.kind === "query" ||
      (op.kind === "prove" && (!synthesizesAuthorize(bundle) || op.predicate !== "authorize"))
    )
      needed.add(op.relation ?? op.predicate);
    else {
      needed.add("allow");
      needed.add("deny");
    }
  }
  for (const name of needed)
    for (const rule of rules)
      if (rule.head.predicate === name) {
        for (const item of dependencies(rule.body)) needed.add(item.predicate);
      }
  return rules.filter((rule) => needed.has(rule.head.predicate));
}

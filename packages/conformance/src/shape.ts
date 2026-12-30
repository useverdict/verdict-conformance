import { parseSql } from "./sql-cst.js";
import type { Node } from "./sql-cst.js";
import type { Dialect } from "./sql-lexer.js";
export { parseSql };
export type { Dialect };
import type { SemanticBundle, BundleRequest, BundleOperation, WhereAst } from "@useverdict/oracle";
import type { Telemetry } from "./worker.js";
import { dependencies, cycles } from "./dependencies.js";
import { analyzeExplain } from "./explain.js";

export type ShapeVector = {
  sqlBytes: number;
  repeatedTableRefs: number;
  leafFences: number;
  wrapperSelects: number;
  nonRecursiveLaterals: number;
  redundantPredicates: number;
  unprunedExistsAliases: number;
  unprunedBooleanWrappers: number;
  unnecessaryEscapeStrings: number;
  recursiveCteCount: number;
  nonRecursiveCteCount: number;
  joinCount: number;
  unionBranchCount: number;
  maxSubqueryDepth: number;
  boxedTermOps: number;
  typedColTextCasts: number;
  indexScanRatio: number | null;
};

export function diffShapeVectors(left: ShapeVector, right: ShapeVector) {
  return (Object.keys(left) as (keyof ShapeVector)[])
    .filter((key) => left[key] !== right[key])
    .map((key) => ({ key, left: left[key], right: right[key] }));
}

export function analyzeSql(
  bundle: SemanticBundle,
  request: BundleRequest,
  op: BundleOperation,
  t: Telemetry,
  dialect: Dialect,
) {
  const vector: ShapeVector = {
    sqlBytes: 0,
    repeatedTableRefs: 0,
    leafFences: 0,
    wrapperSelects: 0,
    nonRecursiveLaterals: 0,
    redundantPredicates: 0,
    unprunedExistsAliases: 0,
    unprunedBooleanWrappers: 0,
    unnecessaryEscapeStrings: 0,
    recursiveCteCount: 0,
    nonRecursiveCteCount: 0,
    joinCount: 0,
    unionBranchCount: 0,
    maxSubqueryDepth: 0,
    boxedTermOps: 0,
    typedColTextCasts: 0,
    indexScanRatio: null,
  };
  if (!t.sql.length) return { vector, failures: t.paramCount ? ["binds"] : [] };
  const deps = dependencies(bundle, op);
  const failures = new Set<string>();
  const aliases = new Map<string, string>();
  const predicates = new Map<string, Set<string>>();
  let recursive = false;
  let slots = 0;
  let statements = 0;
  const budgets: { params: number; typed: boolean }[] = [];
  let staged = 0;
  let allEmpty = true;
  for (const sql of t.sql) {
    vector.sqlBytes += Buffer.byteLength(sql);
    const tree = parseSql(sql, dialect);
    if (dialect === "pg") {
      for (const [i, token] of tree.tokens.entries()) {
        const prefix = tree.tokens[i - 1];
        if (
          token.kind === "literal" &&
          token.text.startsWith("'") &&
          !token.text.includes("\\") &&
          prefix?.end === token.start &&
          prefix.text.toUpperCase() === "E"
        )
          vector.unnecessaryEscapeStrings++;
      }
    }
    for (const statement of tree.children) {
      if (
        (op.kind === "authorize" ||
          (op.kind === "query" && op.args.every((arg) => "bound" in arg))) &&
        booleanWrapper(statement)
      )
        vector.unprunedBooleanWrappers++;
      measureQuality(statement, sql, dialect, vector);
      statements++;
      allEmpty &&= staticEmpty(statement);
      let params = 0;
      let typed = false;
      let unions = 0;

      walk(statement, (node, _depth, scope) => {
        if (node.kind === "source" && node.name) {
          aliases.set(node.alias ?? node.name, node.name);
        }
        if (
          dialect === "sqlite" &&
          (node.kind === "column" || node.kind === "projection") &&
          /^t\d+_typeCode$/i.test(node.alias ?? node.name ?? "")
        )
          typed = true;
        if (node.kind === "join") vector.joinCount++;
        if (node.kind === "union" && node.name === "UNION") unions++;
        if (node.kind === "parameter") {
          const index = node.name!.slice(1);
          params = index ? Math.max(params, Number(index)) : params + 1;
        }
        if (node.kind === "select" && node.children[0]?.kind === "with") {
          const clause = node.children[0];
          const hasKeyword = clause.name === "RECURSIVE";
          recursive ||= hasKeyword;
          const counts = ctes(clause, node.children.slice(1), dialect, op);
          if (hasKeyword && !counts.recursive && !counts.nested) failures.add("recursion");
          vector.recursiveCteCount += counts.recursive;
          vector.nonRecursiveCteCount += counts.ordinary;
          staged += counts.staged;
        }
        if (node.kind === "select" && identity(node)) failures.add("identity");
        if (node.kind === "function" && /^(to_jsonb|json_extract)$/i.test(node.name!))
          vector.boxedTermOps++;
        if (node.kind === "extract" && node.name === "{}") vector.boxedTermOps++;
        if (node.kind === "projection") {
          const column = node.children[0];
          const tag =
            node.alias ??
            (node.children.length === 1 && column.kind === "column" ? column.name : undefined);
          if (
            tag &&
            /^t\d+_tag$/i.test(tag) &&
            !literalTag(column) &&
            !(column.qualifier && scope.get(column.qualifier) === null)
          )
            vector.boxedTermOps++;
        }
      });
      slots += params;
      budgets.push({ params, typed });
      vector.unionBranchCount += unions ? unions + 1 : 0;
    }
    // Filter results are serialized to the wire format after native matching.
    // Only the outer value paired with a literal tag is a serialization cast.
    const outputs = new Set<Node>();
    if (op.kind === "filter") {
      for (const statement of tree.children) {
        const select =
          statement.name === "query"
            ? statement.children.find((c) => c.kind === "select")
            : statement;
        const columns = select?.children.find(
          (c) => c.kind === "clause" && c.name === "SELECT",
        )?.children;
        if (!columns?.some((c) => c.alias === "t0_tag" && literalTag(c.children[0]))) continue;
        let value = columns.find((c) => c.alias === "t0_value")?.children[0];
        while (value?.kind === "collate" && value.children.length === 1) value = value.children[0];
        if (value?.kind === "cast") outputs.add(value);
      }
    }
    walk(tree, (node, depth, scope) => {
      vector.maxSubqueryDepth = Math.max(vector.maxSubqueryDepth, depth);
      if (node.kind === "clause" && (node.name === "ON" || node.name === "WHERE")) {
        walk(node, (term) => {
          if (term.kind !== "column" || !term.name) return;
          if (!term.qualifier) {
            for (const table of scope.values())
              if (table && deps.indexes.get(table)?.has(term.name)) {
                const columns = predicates.get(table) ?? new Set<string>();
                columns.add(term.name);
                predicates.set(table, columns);
              }
            return;
          }
          const table = scope.get(term.qualifier);
          if (!table || !deps.indexes.get(table)?.has(term.name)) return;
          const columns = predicates.get(table) ?? new Set<string>();
          columns.add(term.name);
          predicates.set(table, columns);
        });
      }
      if (
        outputs.has(node) ||
        node.kind !== "cast" ||
        node.name?.toLowerCase() !== "text" ||
        node.children.length !== 1
      )
        return;
      let expr = node.children[0];
      while ((expr.kind === "group" || expr.kind === "collate") && expr.children.length === 1)
        expr = expr.children[0];
      if (expr.kind !== "column" || !expr.name) return;
      if (expr.qualifier) {
        const table = scope.get(expr.qualifier) ?? expr.qualifier;
        if (deps.typed.get(table)?.has(expr.name)) vector.typedColTextCasts++;
      } else if (
        [...scope.values()].some((table) => table && deps.typed.get(table)?.has(expr.name!))
      )
        vector.typedColTextCasts++;
    });
  }
  if (deps.homogeneous && (vector.boxedTermOps || vector.typedColTextCasts)) failures.add("native");
  if (
    (!allEmpty && recursive !== deps.cycles > 0) ||
    recursive !== vector.recursiveCteCount > 0 ||
    vector.recursiveCteCount > deps.cycles * statements * (op.kind === "prove" ? 3 : 1)
  )
    failures.add("recursion");
  if (vector.nonRecursiveCteCount - staged > deps.shared * statements) failures.add("cte");
  const inputs =
    op.kind === "prove"
      ? op.terms.length
      : op.kind === "query"
        ? op.args.filter((a) => "bound" in a).length
        : 2 + (op.kind === "authorize" ? 1 : op.kind === "filter" ? op.candidates.length : 0);
  const host =
    op.kind === "sql.exists" && op.pairs
      ? 2 * op.pairs.length
      : op.kind === "sql.exists" || op.kind === "sql.enumerate"
        ? op.candidateDomain.length
        : 0;
  const fragments = op.kind === "sql.exists" ? (op.fragments?.length ?? 1) : 1;
  const filters = bundle.declarations.tables
    .filter((t) => deps.graph.has(t.predicate) && t.where)
    .reduce((sum, t) => sum + whereBinds(t.where!), 0);
  if (
    slots !== t.paramCount ||
    budgets.some(({ params, typed: typedInputs }) => {
      const context = bundle.declarations.predicates
        .filter((p) => p.acceptContext && (typedInputs || deps.graph.has(p.name)))
        .reduce(
          (sum, p) =>
            sum +
            p.argTypes.length *
              Math.max(
                1,
                request.contextFacts.filter((f) => (f.relation ?? f.predicate) === p.name).length,
              ),
          0,
        );
      const candidateSlots =
        typedInputs && op.kind === "filter"
          ? op.candidates.length
          : typedInputs && op.kind === "sql.exists" && !op.pairs
            ? op.candidateDomain.length
            : 0;
      const contextSlots = typedInputs ? 2 * context : context;
      const globalSlots = typedInputs ? 2 * bundle.declarations.globals.length : deps.globals.size;
      return (
        params > host + candidateSlots + fragments * (inputs + globalSlots + contextSlots + filters)
      );
    })
  )
    failures.add("binds");
  if (t.explain !== undefined) {
    const plan = analyzeExplain(t.explain, dialect, deps.lookups, aliases, {
      indexNames: deps.indexNames,
      predicates,
    });
    vector.indexScanRatio = plan.ratio;
    if (!plan.valid) failures.add("explain");
  }
  return { vector, failures: [...failures] };
}

function staticEmpty(node: Node | undefined): boolean {
  if (!node) return false;
  if (node.kind === "subquery" || node.name === "query")
    return node.children.length === 1 && staticEmpty(node.children[0]);
  if (node.kind !== "select") return false;
  const where = node.children.find((c) => c.kind === "clause" && c.name === "WHERE");
  let expr = where?.children.length === 1 ? where.children[0] : undefined;
  while (expr?.kind === "group" && expr.children.length === 1) expr = expr.children[0];
  if (expr?.name?.toUpperCase() === "FALSE") return true;
  const from = node.children.find((c) => c.kind === "clause" && c.name === "FROM");
  return (
    !!from &&
    !from.children.some((c) => c.kind === "join" && c.name !== "JOIN" && c.name !== "INNER JOIN") &&
    from.children.some((c) => c.kind === "source" && staticEmpty(c.children[0]))
  );
}

function literalTag(node: Node): boolean {
  while ((node.kind === "cast" || node.kind === "collate") && node.children.length === 1)
    node = node.children[0];
  return (
    node.kind === "literal" &&
    /^'(?:identity:[^']+|string|int|integer|bool|boolean|timestamptz)'$/.test(node.name ?? "")
  );
}

function whereBinds(where: WhereAst): number {
  return "items" in where
    ? where.items.reduce((sum, item) => sum + whereBinds(item), 0)
    : where.kind === "cmp"
      ? 1
      : 0;
}

function walk(
  node: Node,
  visit: (node: Node, depth: number, scope: Map<string, string | null>) => void,
  depth = 0,
  scope = new Map<string, string | null>(),
) {
  if (node.kind === "select" && node.name !== "query") {
    scope = new Map(scope);
    const from = node.children.find((c) => c.kind === "clause" && c.name === "FROM");
    if (from) collectSources(from, scope);
  }
  visit(node, depth, scope);
  for (const child of node.children)
    walk(child, visit, depth + (node.kind === "subquery" ? 1 : 0), scope);
}

function collectSources(node: Node, scope: Map<string, string | null>) {
  if (node.kind === "source") {
    if (node.name || node.alias)
      scope.set(node.alias ?? node.name!, staticEmpty(node.children[0]) ? null : (node.name ?? ""));
    if (node.alias || node.name) return;
  } else if (node.kind !== "group" && node.kind !== "clause") return;
  for (const child of node.children) collectSources(child, scope);
}

function isInputValue(node: Node): boolean {
  if (node.kind === "literal" || node.kind === "parameter") return true;
  if (node.kind === "operator")
    return [",", "+", "-", "NULL", "TRUE", "FALSE"].includes(node.name ?? "");
  return (
    (node.kind === "cast" || node.kind === "group" || node.kind === "collate") &&
    node.children.every(isInputValue)
  );
}

function ctes(clause: Node, body: Node[], dialect: Dialect, op: BundleOperation) {
  const key = (name: string) => (dialect === "sqlite" ? name.toLowerCase() : name);
  function collectReferences(node: Node, refs: string[], shadowed = new Set<string>()) {
    if (node.kind === "select" && node.children[0]?.kind === "with")
      shadowed = new Set([...shadowed, ...node.children[0].children.map((c) => key(c.name!))]);
    if (node.kind === "source" && node.name && !shadowed.has(key(node.name)))
      refs.push(key(node.name));
    for (const child of node.children) collectReferences(child, refs, shadowed);
  }
  const graph = new Map<string, string[]>();
  let ordinary = 0;
  const nested = new Set<string>();
  for (const cte of clause.children) {
    const refs: string[] = [];
    let input = false;
    let values = false;
    let outer = false;
    let physical = false;
    collectReferences(cte, refs);
    walk(cte, (node) => {
      if (node.kind === "select" && node.name === "VALUES")
        values = node.children.every(isInputValue);
      if (
        node.kind === "select" &&
        node.name === "SELECT" &&
        node.children.length === 1 &&
        node.children[0].children.every(
          (p) =>
            p.kind === "projection" &&
            p.children.length === 1 &&
            p.children[0].kind === "column" &&
            p.children[0].qualifier,
        )
      )
        outer = true;
      if (node.kind === "with" && node.name === "RECURSIVE") nested.add(key(cte.name!));
      if (node.kind === "function" && /^(unnest|json_each|jsonb_array_elements)$/i.test(node.name!))
        input = true;
      if (node.kind === "parameter") physical = true;
    });
    graph.set(key(cte.name!), refs);
    const host = op.kind === "filter" || op.kind === "sql.exists" || op.kind === "sql.enumerate";
    if (!(((host && (values || outer)) || (input && physical)) && !refs.length)) ordinary++;
  }
  const work: string[] = [];
  for (const branch of body) collectReferences(branch, work);
  const reachable = new Map<string, string[]>();
  for (const name of work) {
    const refs = graph.get(name);
    if (!refs || reachable.has(name)) continue;
    reachable.set(name, refs);
    work.push(...refs);
  }
  const recursive = cycles(reachable);
  const uses = new Map<string, number>();
  for (const ref of [...work, ...[...reachable.values()].flat()])
    uses.set(ref, (uses.get(ref) ?? 0) + 1);
  const specialized = [...reachable.keys()].filter((name) => {
    const base = name.replace(/_\d+$/, "");
    return (
      base !== name && reachable.has(base) && (uses.get(name) ?? 0) > 1 && (uses.get(base) ?? 0) > 1
    );
  }).length;
  const staged = [...nested].filter((name) => reachable.has(name)).length;
  return {
    recursive,
    ordinary: ordinary - recursive,
    nested: staged > 0,
    staged: staged + specialized,
  };
}

function identity(stmt: Node) {
  if (stmt.name !== "SELECT" || stmt.children.length !== 2) return false;
  const [select, from] = stmt.children;
  if (select.children.length !== 1 || from.name !== "FROM" || from.children.length !== 1)
    return false;
  const projection = select.children[0];
  const column = projection.children[0];
  const source = from.children[0];
  if (
    projection.alias ||
    projection.children.length !== 1 ||
    column.kind !== "wildcard" ||
    column.name !== "*" ||
    !column.qualifier ||
    source.alias !== column.qualifier ||
    source.children[0]?.kind !== "subquery"
  )
    return false;
  const query = source.children[0].children[0];
  if (query.children.length !== 1) return false;
  const inner = query.children[0];
  return (
    inner.name === "SELECT" &&
    !inner.children.some((c) => ["GROUP", "LIMIT", "OFFSET", "FETCH"].includes(c.name ?? ""))
  );
}

// Inspect the outer SELECT only. A DISTINCT projection inside EXISTS or a CTE
// does not determine how the worker returns the boolean result.
function booleanWrapper(statement: Node) {
  if (statement.name === "query" && statement.children.some((c) => c.kind === "union"))
    return false;
  const select =
    statement.name === "query" ? statement.children.find((c) => c.kind === "select") : statement;
  if (
    select?.name !== "DISTINCT" ||
    select.children.some(
      (c) => (c.name === "LIMIT" || c.name === "FETCH") && c.children.some((t) => t.name === "1"),
    )
  )
    return false;
  const columns = select.children.find((c) => c.name === "SELECT")?.children;
  const sources = select.children.find((c) => c.name === "FROM")?.children;
  const value = columns?.[0]?.children[0];
  return (
    columns?.length === 1 &&
    columns[0].children.length === 1 &&
    value?.kind === "literal" &&
    value.name === "1" &&
    sources?.length === 1 &&
    sources[0].children[0]?.kind === "subquery"
  );
}

function measureQuality(statement: Node, sql: string, dialect: Dialect, vector: ShapeVector) {
  const refs = new Map<string, number>();
  const key = (name: string) => (dialect === "sqlite" ? name.toLowerCase() : name);
  const text = (node: Node) => sql.slice(node.start, node.end);
  function visit(
    node: Node,
    names: Set<string>,
    recursive = false,
    step = false,
    semi = false,
    existsProjection = false,
  ) {
    const withClause = node.children[0]?.kind === "with" ? node.children[0] : undefined;
    if (withClause) {
      names = new Set(names);
      for (const cte of withClause.children) names.add(key(cte.name!));
      recursive ||= withClause.name === "RECURSIVE";
    }
    if (node.kind === "source") {
      const source = node.children[0];
      if (node.name && (source.qualifier || !names.has(key(node.name)))) {
        const table = key(
          text(source)
            .replaceAll(/\s*\.\s*/g, ".")
            .replaceAll('"', ""),
        );
        const count = (refs.get(table) ?? 0) + 1;
        refs.set(table, count);
        vector.repeatedTableRefs = Math.max(vector.repeatedTableRefs, count);
      }
      if (!recursive && source?.kind === "subquery" && /^LATERAL\b/i.test(text(node)))
        vector.nonRecursiveLaterals++;
    }
    if (node.kind === "select" && node.name !== "query") {
      const select = node.children.find((c) => c.name === "SELECT");
      const from = node.children.find((c) => c.name === "FROM");
      const where = node.children.find((c) => c.name === "WHERE");
      const projection = select?.children[0];
      if (
        node.name === "SELECT" &&
        select?.children.length === 1 &&
        projection?.children.length === 1 &&
        projection.children[0].name === "*" &&
        from?.children.length === 1 &&
        from.children[0].children[0]?.kind === "subquery"
      )
        vector.wrapperSelects++;
      if (
        !step &&
        !semi &&
        node.children.some((c) =>
          dialect === "pg"
            ? c.name === "OFFSET" && c.children[0]?.name === "0"
            : c.name === "LIMIT" && c.children[0]?.name === "-" && c.children[1]?.name === "1",
        )
      )
        vector.leafFences++;
      if (where) vector.redundantPredicates += redundancies(where, from);
      if (existsProjection && select) {
        const used = new Set<string>();
        for (const clause of node.children)
          if (clause.name !== "SELECT")
            walk(clause, (c) => {
              if (c.kind === "column" && !c.qualifier) used.add(key(c.name!));
            });
        for (const item of select.children)
          if (item.alias && !used.has(key(item.alias))) vector.unprunedExistsAliases++;
      }
    }
    if (node.kind === "cte" && recursive) {
      const query = node.children[0].children[0];
      for (const branch of query.children) {
        let self = false;
        walk(branch, (c) => {
          if (c.kind === "source" && c.name && key(c.name) === key(node.name!)) self = true;
        });
        visit(branch, names, recursive, step || self);
      }
      return;
    }
    for (const [i, child] of node.children.entries()) {
      const previous = node.children[i - 1]?.name;
      const exists = child.kind === "subquery" && previous === "EXISTS";
      const wrapper = child.kind === "subquery" && (exists || previous === "IN");
      const nested = node.kind === "subquery" || node.name === "query";
      visit(
        child,
        names,
        recursive,
        step,
        wrapper || (semi && nested),
        exists || (existsProjection && nested),
      );
    }
  }
  visit(statement, new Set());
}

function conjuncts(nodes: Node[]): Node[][] {
  if (nodes.some((n) => n.name === "OR")) return [];
  const parts: Node[][] = [];
  let start = 0;
  for (let i = 0; i <= nodes.length; i++) {
    if (i < nodes.length && nodes[i].name !== "AND") continue;
    const part = nodes.slice(start, i);
    if (part.length === 1 && part[0].kind === "group") parts.push(...conjuncts(part[0].children));
    else parts.push(part);
    start = i + 1;
  }
  return parts;
}

function redundancies(where: Node, from?: Node) {
  const strict = new Set<string>();
  const checks: string[] = [];
  const equalities = new Set<string>();
  let duplicates = 0;
  const column = (node: Node) => JSON.stringify([node.qualifier, node.name]);
  for (const part of conjuncts(where.children)) {
    const [first, op, right, last] = part;
    if (first?.kind !== "column") continue;
    if (part.length === 4 && op.name === "IS" && right.name === "NOT" && last.name === "NULL")
      checks.push(column(first));
    if (part.length !== 3 || !["=", "!=", "<>", "<", "<=", ">", ">=", "IN"].includes(op.name!))
      continue;
    strict.add(column(first));
    if (right.kind === "column") strict.add(column(right));
    if (op.name !== "=" || right.kind !== "parameter" || right.name === "?") continue;
    const equality = JSON.stringify([column(first), right.name]);
    if (equalities.has(equality) || innerEquality(from, first, right.name!)) duplicates++;
    equalities.add(equality);
  }
  return duplicates + checks.filter((c) => strict.has(c)).length;
}

function innerEquality(from: Node | undefined, outer: Node, parameter: string) {
  const sources = from?.children.filter((c) => c.kind === "source") ?? [];
  const source = sources.find((c) =>
    outer.qualifier ? c.alias === outer.qualifier : sources.length === 1,
  );
  const query = source?.children[0]?.children[0];
  if (query?.name !== "query" || query.children.length !== 1) return false;
  const select = query.children[0];
  const projections = select.children.find((c) => c.name === "SELECT")?.children;
  const where = select.children.find((c) => c.name === "WHERE");
  if (!where || !projections) return false;
  const projected = projections.find(
    (p) =>
      p.children.length === 1 &&
      p.children[0].kind === "column" &&
      (p.alias ?? p.children[0].name) === outer.name,
  )?.children[0];
  const wildcard = projections.some((p) => p.children[0].name === "*");
  return conjuncts(where.children).some(
    ([left, op, right]) =>
      left?.kind === "column" &&
      left.name === (projected?.name ?? outer.name) &&
      (projected ? projected.qualifier === left.qualifier : wildcard) &&
      op?.name === "=" &&
      right?.name === parameter,
  );
}

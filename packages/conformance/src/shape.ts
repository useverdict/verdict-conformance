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
    const tree = parseSql(sql, dialect);
    for (const statement of tree.children) {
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

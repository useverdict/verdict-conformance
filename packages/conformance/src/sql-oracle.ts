import { collectReferences, parseSql } from "./sql-cst.js";
import type { Node } from "./sql-cst.js";
import type { Dialect } from "./sql-lexer.js";
import { cycles } from "./dependencies.js";

type Host = {
  compareCst?: boolean;
  tables?: readonly string[];
  enumerate?: boolean;
  candidateTypes?: number;
  actorColumn?: string;
  resourceColumn?: string;
};

type Comparison = { planShape?: string; normalizedCst?: string };
type Binding = { id: string; columns?: string[]; physicalTable?: string };
type Scope = {
  depth: number;
  local: Binding[];
  ctes: Map<string, Binding>;
  sources: Map<string, Binding>;
  outputs: string[];
};
type Shape = {
  recursiveCteCount: number;
  nonRecursiveCteCount: number;
  unionBranchCount: number;
  materialization: string[];
  laterals: number;
  offsetZero: number;
  scans: string[];
};

/** Compare compiler SQL after removing recognized candidate queries from worker telemetry. */
export function compareSql(
  blood: string | undefined,
  target: string,
  dialect: Dialect,
  inline = false,
  host: Host = {},
): Comparison {
  if (!blood) return { planShape: "Blood static result, target emitted SQL" };
  const reference = parseSql(blood, dialect);
  const actual = parseSql(target, dialect);
  const left = normalize(reference, dialect, host);
  if (inline || host.enumerate) {
    const statements = actual.children.filter(
      (n) => n.kind !== "setup" || n.children.some((c) => c.kind === "select"),
    );
    const fragments = statements.map((statement) => {
      const aliases = new Map<string, Map<string, string>>();
      const fragment = extract(statement, inline, host, aliases);
      return fragment && normalize({ ...actual, children: [fragment] }, dialect, host, aliases);
    });
    if (fragments.length && fragments.every((n) => n !== undefined)) {
      const result: Comparison = {};
      for (const fragment of fragments) {
        // A mixed domain includes a separate, statically rejected candidate type.
        if (
          host.candidateTypes === 2 &&
          fragments.length === 2 &&
          fragment.cst === "program:(projection:(FALSE))" &&
          fragments.some((n) => n.cst !== fragment.cst)
        )
          continue;
        const diff = compareNormalized(left, fragment, host.compareCst);
        if (diff.planShape) result.planShape ??= diff.planShape;
        if (diff.normalizedCst) result.normalizedCst ??= diff.normalizedCst;
      }
      return result;
    }
  }
  return compareNormalized(left, normalize(actual, dialect, host), host.compareCst);
}

/** Keep the first difference for each gate even when several candidate groups disagree. */
function compareNormalized(
  left: ReturnType<typeof normalize>,
  right: ReturnType<typeof normalize>,
  compareCst = true,
): Comparison {
  const result: Comparison = {};
  const changes: string[] = [];
  for (const key of Object.keys(left.shape) as (keyof Shape)[]) {
    const expected = JSON.stringify(left.shape[key]);
    const observed = JSON.stringify(right.shape[key]);
    if (compareCst ? expected !== observed : exceedsBound(key, left.shape, right.shape))
      changes.push(key + " Blood " + expected + " target " + observed);
  }
  if (changes.length) result.planShape = changes.join("; ");
  if (compareCst && left.cst !== right.cst) {
    let start = 0;
    while (left.cst[start] === right.cst[start]) start++;
    const excerpt = (s: string) => s.slice(Math.max(0, start - 24), start + 75);
    result.normalizedCst = "Blood " + excerpt(left.cst) + " target " + excerpt(right.cst);
  }
  return result;
}

/** Compare counts independently so a missing scan cannot hide a new table. */
function exceedsBound(key: keyof Shape, blood: Shape, target: Shape) {
  if (key !== "scans" && key !== "materialization") return target[key] > blood[key];
  const remaining = new Map<string, number>();
  for (const item of blood[key]) remaining.set(item, (remaining.get(item) ?? 0) + 1);
  for (const item of target[key]) {
    if (key === "materialization" && item === "NOT MATERIALIZED") continue;
    const count = remaining.get(item) ?? 0;
    if (!count) return true;
    remaining.set(item, count - 1);
  }
  return false;
}

/** Recognize only the outer candidate sources. Nested joins and CTEs belong to the compiler. */
function extract(
  statement: Node,
  inline: boolean,
  host: Host,
  aliases: Map<string, Map<string, string>>,
) {
  if (statement.kind !== "select") return;
  const query = statement.children.find((n) => n.kind === "select");
  if (!query || statement.children.some((n) => n.kind === "union")) return;
  const withClause = statement.children.find((n) => n.kind === "with");
  const from = query.children.find((n) => n.name === "FROM");
  const select = query.children.find((n) => n.name === "SELECT");
  const where = query.children.find((n) => n.name === "WHERE");
  if (!from || !select || query.children.length !== (where ? 3 : 2)) return;
  const source = from.children[0];
  const body = source.children[0];
  const values =
    body.kind === "subquery" &&
    body.children[0]?.children.length === 1 &&
    body.children[0].children[0]?.name === "VALUES";
  const unnest = body.kind === "function" && body.name === "unnest";
  const table = body.path?.join(".") ?? source.name;
  if (table && host.tables?.includes(table)) return;
  const alias = source.alias ?? source.name;
  if (!alias || source.lateral) return;
  const candidate = select.children[0].children[0];
  const column = source.columns?.[0] ?? candidate?.name ?? "id";
  if (!inline) {
    if (withClause) return;
    const joined = from.children[2];
    if (
      table === "vconf_cand_enum" &&
      !where &&
      from.children.length === 4 &&
      from.children[1].name === "JOIN" &&
      from.children[3].name === "ON" &&
      joined?.alias === "permitted" &&
      !joined.lateral &&
      joined.children[0].kind === "subquery"
    )
      return joined.children[0].children[0];
    const predicate = where?.children;
    if (
      (values || unnest) &&
      from.children.length === 1 &&
      predicate?.length === 3 &&
      predicate[1].name === "IN" &&
      predicate[1].kind === "operator" &&
      predicate[2].kind === "subquery"
    )
      return predicate[2].children[0];
    return;
  }
  const projection = (children: Node[]): Node => ({
    kind: "projection",
    children,
    start: query.start,
    end: query.end,
  });
  const candidateSource =
    values || unnest || table === "vconf_cand_exists" || table === "temp._verdict_candidates";
  if (
    where &&
    !withClause &&
    from.children.length === 1 &&
    candidateSource &&
    select.children.length === 1
  ) {
    aliases.set(alias, new Map([[column, "id"]]));
    return projection(where.children);
  }
  if (where) return;
  function decisions(outputs: Node[]) {
    if (!outputs.length) return;
    return projection(outputs.length === 1 ? outputs[0].children : outputs);
  }
  if (!withClause && candidateSource) {
    const decision = select.children[1];
    if (
      select.children.length === 2 &&
      candidate?.qualifier === alias &&
      candidate.name === column
    ) {
      aliases.set(alias, new Map([[column, "id"]]));
      if (from.children.length === 1 && decision.alias === "decision") return decisions([decision]);
      const lateral = from.children[2];
      const inner = lateral?.children[0]?.children[0];
      const branch = inner?.children[0];
      const output = branch?.children[0]?.children[0];
      if (
        from.children.length === 3 &&
        from.children[1].name === "CROSS JOIN" &&
        lateral.lateral &&
        inner &&
        branch &&
        output &&
        decision.children[0]?.qualifier === lateral.alias &&
        decision.children[0]?.name === "decision" &&
        inner.children.length === 1 &&
        branch.children.length === 1 &&
        branch.children[0].name === "SELECT" &&
        branch.children[0].children.length === 1 &&
        output.alias === "decision"
      )
        return decisions([output]);
    }
  }
  const actor = host.actorColumn ?? "actor";
  const resource = host.resourceColumn ?? "resource";
  const pairs = withClause?.children[0];
  const pairValues =
    withClause?.children.length === 1 &&
    pairs?.name === "pairs" &&
    pairs.children[0].children[0]?.children.length === 1 &&
    pairs.children[0].children[0]?.children[0]?.name === "VALUES";
  if (
    ((pairValues && table === "pairs") || (!withClause && table === "temp._verdict_pairs")) &&
    from.children.length === 4 &&
    from.children[1].name === "JOIN" &&
    from.children[2].name === source.name &&
    from.children[2].alias &&
    from.children[2].children[0].path?.join(".") === body.path?.join(".") &&
    !from.children[2].lateral &&
    from.children[3].name === "USING" &&
    from.children[3].children[0]?.children[0]?.name === "pair_index" &&
    select.children[0].children[0]?.name === "pair_index"
  ) {
    aliases.set(alias, new Map([[actor, actor]]));
    aliases.set(from.children[2].alias!, new Map([[resource, resource]]));
    return decisions(select.children.slice(1));
  }
  const sharedPairs = withClause?.children.length === 1 && pairs?.name === "authorized_pairs";
  if (
    (!withClause || sharedPairs) &&
    from.children.length === 1 &&
    (table === "vconf_pairs" ||
      (values &&
        candidate?.name === "column1" &&
        select.children[1]?.children[0]?.name === "column2"))
  ) {
    const skip = values ? 2 : 1;
    aliases.set(
      alias,
      new Map(
        values
          ? [
              ["column1", actor],
              ["column2", resource],
            ]
          : [
              [actor, actor],
              [resource, resource],
            ],
      ),
    );
    const predicates = decisions(select.children.slice(skip));
    // Rust shares an authorized relation across both decisions. Keep its compiler CTE.
    if (predicates && sharedPairs) return { ...statement, children: [withClause, predicates] };
    return predicates;
  }
  return;
}

/** Resolve names at their declaration sites, preserving physical names and correlated references. */
function normalize(
  root: Node,
  dialect: Dialect,
  host: Host,
  aliases = new Map<string, Map<string, string>>(),
) {
  const shape: Shape = {
    recursiveCteCount: 0,
    nonRecursiveCteCount: 0,
    unionBranchCount: 0,
    materialization: [],
    laterals: 0,
    offsetZero: 0,
    scans: [],
  };
  const key = (s: string) => (dialect === "sqlite" ? s.toLowerCase() : s);
  const slots = new Map<string, number>();
  let lastSlot = 0;
  const sources = new Map<Node, string>();
  const ctes = new Map<Node, string>();
  const aliasSources = new Set<Node>();
  const bareCtes = new Set<Node>();
  // Escape literal and identifier text so only parameter nodes can introduce markers.
  const marker = /@\{(\d+)\}/g;
  const quote = (s: string) => JSON.stringify(s).replaceAll("@", "\\u0040");
  const parameters = new Map<number, number>();

  function visit(node: Node, scope: Scope): string {
    const { kind, children } = node;
    let name = node.name ?? "";
    if (kind === "select") {
      scope = {
        ...scope,
        depth: scope.depth + 1,
        local: [],
        sources: new Map(scope.sources),
        outputs: outputs(node),
      };
      const withClause = children.find((n) => n.kind === "with");
      if (withClause) {
        scope.ctes = new Map(scope.ctes);
        for (const [index, cte] of withClause.children.entries()) {
          const id = "cte" + scope.depth + "." + index;
          ctes.set(cte, id);
          scope.ctes.set(key(cte.name!), { id, columns: outputs(cte) });
        }
        for (const cte of withClause.children) {
          const source = passThroughSource(cte);
          if (!source || (!source.children[0].qualifier && scope.ctes.has(key(source.name!))))
            continue;
          scope.ctes.get(key(cte.name!))!.physicalTable = physicalTable(source);
          aliasSources.add(source);
          bareCtes.add(cte);
        }
        countCtes(withClause, shape, key, bareCtes);
      }
      const from = children.find((n) => n.name === "FROM");
      if (from) bindSources(from, scope);
      const unions = children.filter((n) => n.kind === "union" && n.name === "UNION").length;
      if (unions) shape.unionBranchCount += unions + 1;
    }
    if (kind === "source") {
      if (node.lateral) shape.laterals++;
      const relation = sources.get(node);
      if (relation !== undefined) return "source(" + relation + ")";
    }
    if (kind === "cte") name = ctes.get(node)!;
    if (kind === "clause" && name === "OFFSET" && children[0]?.name === "0") shape.offsetZero++;
    if (kind === "column" || kind === "wildcard") {
      const qualifier = node.qualifier && key(node.qualifier);
      const binding = qualifier
        ? scope.sources.get(qualifier)
        : scope.local.length === 1
          ? scope.local[0]
          : undefined;
      const column = key(name);
      const outer = qualifier && !binding && aliases.get(qualifier)?.get(column);
      if (outer) return quote("c") + "." + quote(outer);
      const index = binding?.columns?.indexOf(column) ?? -1;
      if (index >= 0) name = "out" + index;
      else if (!qualifier && scope.outputs.includes(column))
        name = "out" + scope.outputs.indexOf(column);
      else name = quote(column);
      return (binding?.id ?? (qualifier ? quote(qualifier) : "")) + "." + name;
    }
    if (kind === "parameter") {
      const slot = name === "?" ? ++lastSlot : Number(name.slice(1));
      lastSlot = Math.max(lastSlot, slot);
      if (!parameters.has(slot)) parameters.set(slot, parameters.size);
      return "@{" + parameters.get(slot) + "}";
    }
    if (kind === "group" && children.length === 1) return visit(children[0], scope);
    if (kind === "cast") {
      name = name.toLowerCase();
      if (dialect === "pg")
        name = name
          .replace(/^timestamp with time zone(?=\[|$)/, "timestamptz")
          .replace(/^int8(?=\[|$)/, "bigint");
    }
    if (
      kind === "literal" ||
      kind === "function" ||
      kind === "cast" ||
      kind === "collate" ||
      kind === "extract"
    )
      name = quote(name);
    if (kind === "operator") return name === "<>" ? "!=" : name;
    if (kind === "clause" && name !== "ORDER" && name !== "GROUP")
      scope = { ...scope, outputs: [] };
    const body = expression(children, scope);
    if (kind === "group") return "(" + body + ")";

    return (
      kind +
      ":" +
      name +
      (node.modifier ?? "") +
      (node.materialization ?? "") +
      (node.lateral ? " LATERAL" : "") +
      "(" +
      body +
      ")"
    );
  }

  function outputs(node: Node): string[] {
    if (node.columns) return node.columns.map(key);
    if (node.kind === "clause" && node.name === "SELECT")
      return node.children.map((p) =>
        key(
          p.alias ??
            (p.children.length === 1 && p.children[0].kind === "column" ? p.children[0].name! : ""),
        ),
      );
    const branch = node.children.find(
      (c) =>
        c.kind === "select" ||
        c.kind === "subquery" ||
        (c.kind === "clause" && c.name === "SELECT"),
    );
    return branch ? outputs(branch) : [];
  }

  /** Use the same schema normalization for direct and aliased scans. */
  function physicalTable(source: Node) {
    const path = source.children[0].path?.map(key) ?? [key(source.name!)];
    if (
      path.length === 2 &&
      (path[0] === (dialect === "pg" ? "public" : "main") ||
        (dialect === "pg" &&
          /^(?:fuzz|vconf)_[a-z0-9_]+$/.test(path[0]) &&
          host.tables?.includes(path[1])))
    )
      path.shift();
    const table = path.join(".");
    return table;
  }

  function bindSources(from: Node, scope: Scope) {
    for (const source of from.children) {
      if (source.kind !== "source") continue;
      const body = source.children[0];
      const alias = source.alias ?? source.name;
      const cte = source.name && !body.qualifier ? scope.ctes.get(key(source.name)) : undefined;
      if (source.name) {
        const table = physicalTable(source);
        if (cte?.physicalTable) shape.scans.push(cte.physicalTable);
        else if (!cte && !aliasSources.has(source)) shape.scans.push(table);
        sources.set(source, cte?.id ?? quote(table));
      }
      const binding = {
        id: "src" + scope.depth + "." + scope.local.length,
        columns:
          source.columns?.map(key) ??
          cte?.columns ??
          (body.kind === "subquery" ? outputs(body) : undefined),
      };
      scope.local.push(binding);
      if (alias) scope.sources.set(key(alias), binding);
      if (body.kind === "group") bindSources(body, scope);
    }
  }

  // Order Boolean operands before numbering parameters. Keep parentheses around
  // arithmetic and other compound operands where they affect precedence.
  function expression(nodes: Node[], scope: Scope): string {
    for (const op of ["OR", "AND"]) {
      const parts: Node[][] = [[]];
      for (const n of nodes) {
        if (n.kind === "operator" && n.name === op) parts.push([]);
        else parts.at(-1)!.push(n);
      }
      if (parts.length > 1) {
        const sorted = parts
          .map((part) => expression(part, scope))
          .sort((a, b) => {
            const left = a.replace(marker, "@"),
              right = b.replace(marker, "@");
            return left < right ? -1 : left > right ? 1 : 0;
          });
        return op + "(" + sorted.join(",") + ")";
      }
    }
    if (nodes[0]?.name === "NOT" && nodes[0].kind === "operator") {
      const operand =
        nodes.length === 2 && nodes[1].kind === "group" ? nodes[1].children : nodes.slice(1);
      if (
        operand.length >= 3 &&
        operand.at(-2)?.kind === "operator" &&
        operand.at(-1)?.kind === "operator" &&
        operand.at(-2)?.name === "IS" &&
        operand.at(-1)?.name === "NULL" &&
        !operand.slice(0, -2).some((n) => n.name === "AND" || n.name === "OR" || n.name === "IS")
      )
        return (
          operand
            .slice(0, -2)
            .map((n) => visit(n, scope))
            .join(" ") + " IS NOT NULL"
        );
    }
    if (nodes.length === 1 && nodes[0].kind === "group")
      return expression(nodes[0].children, scope);
    return nodes.map((n) => visit(n, scope)).join(" ");
  }
  const text = visit(root, {
    depth: 0,
    local: [],
    ctes: new Map(),
    sources: new Map(),
    outputs: [],
  });
  const cst = text.replace(marker, (_, slot: string) => {
    if (!slots.has(slot)) slots.set(slot, slots.size);
    return "@" + slots.get(slot);
  });
  shape.scans.sort();
  return { shape, cst };
}

/** Only a bare SELECT * can be charged at each reference instead of its definition. */
function passThroughSource(cte: Node) {
  if (cte.materialization === "MATERIALIZED" || cte.columns) return;
  const query = cte.children[0].children[0];
  if (query.children.length !== 1) return;
  const select = query.children[0];
  if (select.name !== "SELECT" || select.children.length !== 2) return;
  const [projection, from] = select.children;
  if (projection.children.length !== 1 || from.name !== "FROM" || from.children.length !== 1)
    return;
  const output = projection.children[0];
  const star = output.children[0];
  if (output.alias || output.children.length !== 1 || star.kind !== "operator" || star.name !== "*")
    return;
  const source = from.children[0];
  if (source.name && !source.alias && !source.lateral) return source;
}

/** Count actual cycles, including ordinary CTEs alongside recursive ones in a WITH block. */
function countCtes(clause: Node, shape: Shape, key: (name: string) => string, aliases: Set<Node>) {
  const graph = new Map<string, string[]>();
  for (const cte of clause.children) {
    if (aliases.has(cte)) continue;
    const refs: string[] = [];
    collectReferences(cte, refs, key);
    graph.set(key(cte.name!), refs);
    shape.materialization.push(cte.materialization ?? "default");
  }
  const recursive = cycles(graph);
  shape.recursiveCteCount += recursive;
  shape.nonRecursiveCteCount += graph.size - recursive;
}

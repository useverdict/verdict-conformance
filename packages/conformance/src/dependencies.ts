import type {
  BundleOperation,
  ConditionAst,
  SemanticBundle,
  RuleTerm,
  RuleAst,
} from "@useverdict/oracle";

export function dependencies(bundle: SemanticBundle, op: BundleOperation) {
  const graph = new Map<string, string[]>();
  const roots =
    op.kind === "query"
      ? [op.relation ?? op.predicate]
      : op.kind === "prove"
        ? [op.relation ?? op.predicate]
        : ["allow", "deny"];
  const bound = new Map<string, Set<number>>();
  const globals = new Set<string>();
  const actions =
    op.kind === "sql.exists" && op.fragments
      ? op.fragments.map((f) => f.action)
      : "action" in op
        ? [op.action]
        : [];
  const candidates = [
    ...bundle.rules.helpers,
    ...bundle.rules.allows,
    ...bundle.rules.denies,
  ].filter((rule) => {
    if (!roots.includes(rule.head.predicate) || !("action" in op)) return true;
    const action = rule.head.terms[1];
    if (
      action?.kind === "const" &&
      action.value.kind === "string" &&
      !actions.includes(action.value.value)
    )
      return false;
    const resource = rule.head.terms[2];
    const type =
      resource?.kind === "var"
        ? resource.typeName
        : resource?.kind === "const" && resource.value.kind === "identity"
          ? resource.value.entityType
          : undefined;
    if (!type) return true;
    if (op.kind === "authorize" && op.resource.kind === "identity")
      return type === op.resource.entityType;
    if ("resourceType" in op) return type === op.resourceType;
    return true;
  });
  const terms = (c: ConditionAst): RuleTerm[] =>
    c.kind === "cmp" ? [c.left, c.right] : "items" in c ? c.items.flatMap(terms) : c.terms;
  function atoms(c: ConditionAst): Extract<ConditionAst, { predicate: string }>[] {
    return "items" in c ? c.items.flatMap(atoms) : "predicate" in c ? [c] : [];
  }
  const { graph: specialized, rules } = sliceDependencies(roots, candidates, actions);
  const work = [...roots];
  for (const name of work) {
    if (graph.has(name)) continue;
    const edges: string[] = [];
    graph.set(name, edges);
    for (const rule of rules) {
      if (rule.head.predicate !== name || !rule.body) continue;
      const body = atoms(rule.body);
      const vars = new Map<string, number>();
      for (const t of terms(rule.body)) {
        if (t.kind === "global") globals.add(t.name);
        if (t.kind === "var") vars.set(t.name, (vars.get(t.name) ?? 0) + 1);
      }
      for (const atom of body) {
        if (name === "deny" && atom.predicate === "allow" && roots.includes("allow")) continue;
        edges.push(atom.predicate);
        const positions = bound.get(atom.predicate) ?? new Set<number>();
        atom.terms.forEach((t, i) => {
          if (
            t.kind === "const" ||
            t.kind === "global" ||
            (t.kind === "var" &&
              ((vars.get(t.name) ?? 0) > 1 ||
                rule.head.terms.some(
                  (h, j) =>
                    h.kind === "var" &&
                    h.name === t.name &&
                    (roots.includes(name)
                      ? op.kind === "prove" ||
                        (op.kind === "query"
                          ? "bound" in op.args[j]!
                          : j < 2 ||
                            op.kind === "authorize" ||
                            op.kind === "filter" ||
                            (op.kind === "sql.exists" && op.correlated))
                      : bound.get(name)?.has(j)),
                )))
          )
            positions.add(i);
        });
        bound.set(atom.predicate, positions);
      }
    }
    work.push(...edges);
  }
  if (op.kind === "query")
    bound.set(
      op.relation ?? op.predicate,
      new Set(op.args.flatMap((a, i) => ("bound" in a ? [i] : []))),
    );
  if (op.kind === "prove")
    bound.set(op.relation ?? op.predicate, new Set(op.terms.map((_, i) => i)));
  const uses = new Map<string, number>();
  for (const edges of graph.values())
    for (const name of edges) uses.set(name, (uses.get(name) ?? 0) + 1);
  const shared = new Set([...uses].filter(([, n]) => n > 1).map(([name]) => name));
  // Inlining a shared helper repeats its inputs. A linear walk also reads its
  // base relation in both the seed and the recursive step.
  const repeated = [...shared];
  for (const [name, edges] of graph) {
    if (!edges.includes(name)) continue;
    shared.add(name);
    for (const child of edges)
      if (child !== name && !shared.has(child)) {
        shared.add(child);
        repeated.push(child);
      }
  }
  for (const name of repeated) {
    for (const child of graph.get(name) ?? [])
      if (!shared.has(child)) {
        shared.add(child);
        repeated.push(child);
      }
  }
  const tables = bundle.declarations.tables.filter((t) => graph.has(t.predicate));
  const storage = new Map<string, Set<string>>();
  const typed = new Map<string, Set<string>>();
  const lookups = new Map<string, Set<string>>();
  const indexes = new Map<string, Set<string>>();
  const indexNames = new Map<string, Map<string, string>>();
  for (const table of tables) {
    const physical = bundle.physicalTables.find((t) => t.tableName === table.tableName);
    for (const index of physical?.indexes ?? [])
      if (index.method === "btree" && index.columns.length) {
        add(indexes, table.tableName, index.columns[0]);
        const names = indexNames.get(table.tableName) ?? new Map<string, string>();
        names.set(index.name, index.columns[0]);
        indexNames.set(table.tableName, names);
      }
    table.columns.forEach(({ column, termType }, i) => {
      const type =
        physical?.columns.find((c) => c.name === column)?.sqlType.toLowerCase() ?? "text";
      const types = storage.get(termType) ?? new Set<string>();
      types.add(type === "varchar" ? "text" : type);
      storage.set(termType, types);
      if (!/^(text|varchar|char)/.test(type)) add(typed, table.tableName, column);
      if (
        bundle.level === "physical-sql" &&
        bound.get(table.predicate)?.has(i) &&
        indexes.get(table.tableName)?.has(column)
      )
        add(lookups, table.tableName, column);
    });
  }
  const positions = new Map<string, Set<string>>();
  for (const rule of rules) {
    if (!graph.has(rule.head.predicate)) continue;
    rule.head.terms.forEach((term, i) => {
      const type =
        term.kind === "const" && term.value.kind === "identity"
          ? term.value.entityType
          : term.kind === "const"
            ? term.value.kind
            : term.typeName;
      if (type && bundle.declarations.entities.includes(type))
        add(positions, rule.head.predicate + ":" + i, type);
    });
  }
  for (const p of bundle.declarations.predicates) {
    if (
      !p.sourceName ||
      !bundle.declarations.predicates.some(
        (other) => other.sourceName === p.sourceName && graph.has(other.name),
      )
    )
      continue;
    p.argTypes.forEach((type, i) => add(positions, p.sourceName + ":" + i, type));
  }
  const inputWildcards = bundle.declarations.predicates.some(
    (p) => graph.has(p.name) && p.inputWildcards?.length,
  );
  const polymorphic = [...positions.values()].some((types) => types.size > 1);
  const sourceNames = new Set(
    bundle.declarations.predicates
      .filter((p) => graph.has(p.name) && p.sourceName)
      .map((p) => p.sourceName!),
  );
  return {
    graph,
    globals,
    typed,
    lookups,
    indexes,
    indexNames,
    homogeneous:
      bundle.level === "physical-sql" &&
      tables.length > 0 &&
      !polymorphic &&
      !inputWildcards &&
      [...storage.values()].every((s) => s.size === 1) &&
      !bundle.declarations.predicates.some(
        (p) =>
          graph.has(p.name) &&
          p.acceptContext &&
          p.argTypes.some((t) => storage.get(t)?.has("uuid")),
      ),
    cycles: cycles(specialized),
    shared:
      polymorphic && sourceNames.size ? graph.size + 1 : inputWildcards ? graph.size : shared.size,
  };
}

function sliceDependencies(roots: string[], rules: RuleAst[], actions: string[]) {
  const graph = new Map<string, string[]>();
  const selected = new Set<RuleAst>();
  const work: { name: string; values: (string | undefined)[] }[] = [];
  for (const name of roots) {
    if (actions.length && ["allow", "deny"].includes(name))
      for (const action of actions) work.push({ name, values: [undefined, action] });
    else work.push({ name, values: [] });
  }
  for (const state of work) {
    const key = JSON.stringify(state);
    if (graph.has(key)) continue;
    const edges: string[] = [];
    graph.set(key, edges);
    for (const rule of rules) {
      if (rule.head.predicate !== state.name) continue;
      const bindings = new Map<string, string>();
      if (
        !rule.head.terms.every((term, i) => {
          const value = state.values[i];
          if (value === undefined) return true;
          if (term.kind === "var") bindings.set(term.name, value);
          return (
            term.kind !== "const" || (term.value.kind === "string" && term.value.value === value)
          );
        })
      )
        continue;
      selected.add(rule);
      if (!rule.body) continue;
      const visit = (c: ConditionAst) => {
        if ("items" in c) c.items.forEach(visit);
        else if ("predicate" in c) {
          const values = c.terms.map((t) =>
            t.kind === "const" && t.value.kind === "string"
              ? t.value.value
              : t.kind === "var"
                ? bindings.get(t.name)
                : undefined,
          );
          const target = { name: c.predicate, values };
          edges.push(JSON.stringify(target));
          work.push(target);
        }
      };
      visit(rule.body);
    }
  }
  return { graph, rules: selected };
}

function add(map: Map<string, Set<string>>, table: string, column: string) {
  const columns = map.get(table) ?? new Set<string>();
  columns.add(column);
  map.set(table, columns);
}

// Mutual reachability partitions the reachable predicates into SCCs.
export function cycles(graph: Map<string, string[]>) {
  const reach = new Map<string, Set<string>>();
  for (const root of graph.keys()) {
    const seen = new Set<string>();
    const queue = [...(graph.get(root) ?? [])];
    for (const name of queue)
      if (!seen.has(name)) {
        seen.add(name);
        queue.push(...(graph.get(name) ?? []));
      }
    reach.set(root, seen);
  }
  const counted = new Set<string>();
  let count = 0;
  for (const [root, seen] of reach)
    if (seen.has(root) && !counted.has(root)) {
      count++;
      for (const name of seen) if (reach.get(name)?.has(root)) counted.add(name);
    }
  return count;
}

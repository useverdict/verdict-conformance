import { canonicalizeGroundValue } from "@useverdict/oracle";
import type {
  BundleRequest,
  ComparisonOp,
  ConditionAst,
  GroundValue,
  RuleTerm,
  SemanticBundle,
  WhereAst,
} from "@useverdict/oracle";

const operators: Record<ComparisonOp, string> = {
  eq: "=",
  neq: "!=",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
};

export function valueType(value: GroundValue): string {
  return value.kind === "identity" ? value.entityType : value.kind;
}

/** Intern typed values without ever interpolating user text into Datalog. */
export class Values {
  readonly entries: GroundValue[] = [];
  private readonly ids = new Map<string, number>();

  id(value: GroundValue): number {
    const bytes = (text: string) => Buffer.from(text).toString("hex");
    const key = JSON.stringify(
      value.kind === "identity"
        ? [value.kind, bytes(value.entityType), bytes(value.id)]
        : value.kind === "int"
          ? [value.kind, BigInt(value.value).toString()]
          : value.kind === "timestamptz"
            ? [value.kind, BigInt(value.epochMicros).toString()]
            : value.kind === "string"
              ? [value.kind, bytes(value.value)]
              : [value.kind, value.value],
    );
    const existing = this.ids.get(key);
    if (existing !== undefined) return existing;
    const id = this.entries.length;
    this.entries.push(canonicalizeGroundValue(value));
    this.ids.set(key, id);
    return id;
  }
}

function atom(name: string, args: (string | number)[]): string {
  return name + "(" + args.join(", ") + ")";
}

function declaration(name: string, arity: number): string {
  return (
    ".decl " +
    atom(
      name,
      Array.from({ length: arity }, (_, i) => "a" + i + ":number"),
    )
  );
}

function rule(head: string, body: string[]): string {
  return head + (body.length ? " :- " + body.join(", ") : "") + ".";
}

/** Expand conjunctions and alternatives independently for each rule. */
function alternatives<T extends ConditionAst | WhereAst>(condition?: T): T[][] {
  if (!condition) return [[]];
  if (condition.kind === "or") return condition.items.flatMap((item) => alternatives(item as T));
  if (condition.kind === "and") {
    return condition.items.reduce<T[][]>(
      (prefixes, item) =>
        prefixes.flatMap((prefix) =>
          alternatives(item as T).map((suffix) => [...prefix, ...suffix]),
        ),
      [[]],
    );
  }
  return [[condition]];
}

export const authorization = Symbol("authorization");

export interface Translation {
  source: string;
  values: Values;
  relations: Map<string | typeof authorization, { name: string; arity: number }>;
}

/** Lower one request into an isolated Soufflé program, including physical row projection. */
export function translate(bundle: SemanticBundle, request: BundleRequest): Translation {
  const values = new Values();
  const relations = new Map<string | typeof authorization, { name: string; arity: number }>();
  const lines: string[] = [];
  const types = new Map<string, number>();
  const typeId = (type: string) => {
    if (!types.has(type)) types.set(type, types.size);
    return types.get(type)!;
  };
  const rel = (name: string | typeof authorization) => relations.get(name)!.name;
  for (const [predicate, arity] of [
    ...bundle.declarations.predicates.map((p) => [p.name, p.argTypes.length] as const),
    ["allow", 3],
    ["deny", 3],
    [authorization, 3],
  ] as const) {
    if (relations.has(predicate)) continue;
    const name = "p" + relations.size;
    relations.set(predicate, { name, arity });
    lines.push(declaration(name, arity));
  }
  lines.push(declaration("typed", 2), declaration("ordered", 3));
  let fresh = 0;
  const variable = () => "V" + fresh++;
  const comparison = (
    op: ComparisonOp,
    left: string | number,
    right: string | number,
  ): string[] => {
    if (op === "eq" || op === "neq") return [left + " " + operators[op] + " " + right];
    const type = variable(),
      a = variable(),
      b = variable();
    return [
      atom("ordered", [left, type, a]),
      atom("ordered", [right, type, b]),
      a + " " + operators[op] + " " + b,
    ];
  };
  for (const fact of [...bundle.groundFacts, ...request.contextFacts]) {
    lines.push(
      rule(
        atom(
          rel(fact.predicate),
          fact.terms.map((v) => values.id(v)),
        ),
        [],
      ),
    );
  }

  for (const [index, mapping] of bundle.declarations.tables.entries()) {
    const table = bundle.physicalTables.find((t) => t.tableName === mapping.tableName)!;
    const cells = "cell" + index;
    const coercions = "coerce" + index;
    const rows = "rows" + index;
    lines.push(declaration(cells, 4), declaration(coercions, 3), declaration(rows, 1));
    const column = (name: string) => table.columns.findIndex((c) => c.name === name);
    for (const [rowId, row] of table.rows.entries()) {
      lines.push(rule(atom(rows, [rowId]), []));
      for (const [colId, col] of table.columns.entries()) {
        const cell = Object.hasOwn(row, col.name) ? row[col.name] : null;
        lines.push(
          rule(
            atom(cells, [rowId, colId, cell == null ? 0 : 1, cell == null ? 0 : values.id(cell)]),
            [],
          ),
        );
        if (cell == null) continue;
        for (const mapped of mapping.columns.filter((c) => c.column === col.name)) {
          const coerced: GroundValue =
            bundle.declarations.entities.includes(mapped.termType) &&
            (cell.kind === "string" || cell.kind === "identity")
              ? {
                  kind: "identity",
                  entityType: mapped.termType,
                  id: cell.kind === "string" ? cell.value : cell.id,
                }
              : cell;
          lines.push(
            rule(
              atom(coercions, [values.id(cell), typeId(mapped.termType), values.id(coerced)]),
              [],
            ),
          );
        }
      }
    }
    const body = [atom(rows, ["R"])];
    const head = mapping.columns.map((mapped) => {
      const raw = variable(),
        projected = variable();
      body.push(
        atom(cells, ["R", column(mapped.column), 1, raw]),
        atom(coercions, [raw, typeId(mapped.termType), projected]),
      );
      return projected;
    });
    for (const branch of alternatives(mapping.where)) {
      const filters = branch.flatMap((where) => {
        if (where.kind === "is_null" || where.kind === "is_not_null") {
          return [atom(cells, ["R", column(where.column), where.kind === "is_null" ? 0 : 1, "_"])];
        }
        if (where.kind !== "cmp") throw new Error("Expected atomic where condition");
        const raw = variable();
        return [
          atom(cells, ["R", column(where.column), 1, raw]),
          ...comparison(where.op, raw, values.id(where.value)),
        ];
      });
      lines.push(rule(atom(rel(mapping.predicate), head), [...body, ...filters]));
    }
  }

  for (const ast of [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies]) {
    const names = new Map<string, string>();
    const term = (t: RuleTerm): string | number => {
      switch (t.kind) {
        case "const":
          return values.id(t.value);
        case "global":
          return values.id(request.runtimeBindings[t.name]!);
        case "wildcard":
          return variable();
        case "var":
          if (!names.has(t.name)) names.set(t.name, variable());
          return names.get(t.name)!;
      }
    };
    const head = atom(rel(ast.head.predicate), ast.head.terms.map(term));
    for (const branch of alternatives(ast.body)) {
      const body = branch.flatMap((condition) => {
        if (condition.kind === "cmp")
          return comparison(condition.op, term(condition.left), term(condition.right));
        if (condition.kind !== "atom" && condition.kind !== "not")
          throw new Error("Expected atomic condition");
        const args = condition.terms.map(term);
        const guards = condition.terms.flatMap((t, i) =>
          "typeName" in t && t.typeName ? [atom("typed", [args[i]!, typeId(t.typeName)])] : [],
        );
        const positive = atom(rel(condition.predicate), args);
        if (condition.kind === "atom") return [positive, ...guards];
        // Project away existential wildcards before negating the typed match.
        const name = "neg" + fresh++;
        const bound = args.filter((_, i) => condition.terms[i]!.kind !== "wildcard");
        lines.push(declaration(name, bound.length), rule(atom(name, bound), [positive, ...guards]));
        return ["!" + atom(name, bound)];
      });
      lines.push(rule(head, body));
    }
  }
  const triple = ["A", "B", "C"];
  lines.push(
    rule(atom(rel(authorization), triple), [
      atom(rel("allow"), triple),
      "!" + atom(rel("deny"), triple),
    ]),
  );
  // String ordering uses dense UTF-8 ranks; numeric measures retain native signed int64.
  const strings = values.entries
    .filter((v) => v.kind === "string")
    .sort((a, b) => Buffer.compare(Buffer.from(a.value), Buffer.from(b.value)));
  const ranks = new Map(strings.map((v, i) => [values.id(v), i]));
  for (const [id, value] of values.entries.entries()) {
    lines.push(rule(atom("typed", [id, typeId(valueType(value))]), []));
    const measure =
      value.kind === "int"
        ? BigInt(value.value).toString()
        : value.kind === "timestamptz"
          ? BigInt(value.epochMicros).toString()
          : value.kind === "string"
            ? ranks.get(id)
            : undefined;
    if (measure !== undefined)
      lines.push(rule(atom("ordered", [id, typeId(value.kind), measure]), []));
  }
  for (const { name } of relations.values()) lines.push(".output " + name);
  return { source: lines.join("\n") + "\n", values, relations };
}

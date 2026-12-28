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

export interface BundleTranslation {
  source: string;
  values: Values;
  requestRelations: Map<string | typeof authorization, { name: string; arity: number }>[];
}

/**
 * Lower all requests of a bundle into one Soufflé program, sharing immutable base facts
 * and physical-table projections while keeping each request's relations strictly isolated.
 */
export function translateBundle(
  bundle: SemanticBundle,
  prefix = "",
  outputOnlyNeeded = false,
): BundleTranslation {
  const values = new Values();
  const lines: string[] = [];
  const types = new Map<string, number>();
  const typeId = (type: string) => {
    if (!types.has(type)) types.set(type, types.size);
    return types.get(type)!;
  };
  const scoped = (name: string) => (prefix ? `${prefix}_${name}` : name);

  const typedRel = scoped("typed");
  const orderedRel = scoped("ordered");
  lines.push(declaration(typedRel, 2), declaration(orderedRel, 3));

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
      atom(orderedRel, [left, type, a]),
      atom(orderedRel, [right, type, b]),
      a + " " + operators[op] + " " + b,
    ];
  };

  // Emit shared base fact relations (ground facts + projected physical tables) once per bundle.
  const baseRelations = new Map<string, { name: string; arity: number }>();
  for (const pred of bundle.declarations.predicates) {
    if (pred.kind !== "fact" || baseRelations.has(pred.name)) continue;
    const name = scoped("base" + baseRelations.size);
    baseRelations.set(pred.name, { name, arity: pred.argTypes.length });
    lines.push(declaration(name, pred.argTypes.length));
  }

  for (const fact of bundle.groundFacts) {
    const baseRel = baseRelations.get(fact.relation ?? fact.predicate)!.name;
    lines.push(
      rule(
        atom(
          baseRel,
          fact.terms.map((v) => values.id(v)),
        ),
        [],
      ),
    );
  }

  if (bundle.declarations.tables.length > 0) {
    const rowsRel = scoped("rows");
    const cellsRel = scoped("cell");
    const coerceRel = scoped("coerce");
    lines.push(declaration(rowsRel, 2), declaration(cellsRel, 5), declaration(coerceRel, 3));

    const tableIdByName = new Map<string, number>();
    const emittedCoercions = new Set<string>();
    const neededTableNames = new Set(bundle.declarations.tables.map((m) => m.tableName));

    for (const table of bundle.physicalTables) {
      if (!neededTableNames.has(table.tableName)) continue;
      const tableId = tableIdByName.size;
      tableIdByName.set(table.tableName, tableId);

      const mappingsForTable = bundle.declarations.tables.filter(
        (m) => m.tableName === table.tableName,
      );
      for (const [rowId, row] of table.rows.entries()) {
        lines.push(rule(atom(rowsRel, [tableId, rowId]), []));
        for (const [colId, col] of table.columns.entries()) {
          const cell = Object.hasOwn(row, col.name) ? row[col.name] : null;
          const cellId = cell == null ? 0 : values.id(cell);
          lines.push(
            rule(atom(cellsRel, [tableId, rowId, colId, cell == null ? 0 : 1, cellId]), []),
          );
          if (cell == null) continue;
          for (const mapping of mappingsForTable) {
            for (const mapped of mapping.columns) {
              if (mapped.column !== col.name) continue;
              const coerced: GroundValue =
                bundle.declarations.entities.includes(mapped.termType) &&
                (cell.kind === "string" || cell.kind === "identity")
                  ? {
                      kind: "identity",
                      entityType: mapped.termType,
                      id: cell.kind === "identity" ? cell.id : cell.value,
                    }
                  : cell;
              const tid = typeId(mapped.termType);
              const cid = values.id(coerced);
              const key = `${cellId}:${tid}:${cid}`;
              if (!emittedCoercions.has(key)) {
                emittedCoercions.add(key);
                lines.push(rule(atom(coerceRel, [cellId, tid, cid]), []));
              }
            }
          }
        }
      }
    }

    for (const mapping of bundle.declarations.tables) {
      const table = bundle.physicalTables.find((t) => t.tableName === mapping.tableName)!;
      const tableId = tableIdByName.get(mapping.tableName)!;
      const column = (name: string) => table.columns.findIndex((c) => c.name === name);
      const body = [atom(rowsRel, [tableId, "R"])];
      const head = mapping.columns.map((mapped) => {
        const raw = variable(),
          projected = variable();
        body.push(
          atom(cellsRel, [tableId, "R", column(mapped.column), 1, raw]),
          atom(coerceRel, [raw, typeId(mapped.termType), projected]),
        );
        return projected;
      });
      const baseRel = baseRelations.get(mapping.predicate)!.name;
      for (const branch of alternatives(mapping.where)) {
        const filters = branch.flatMap((where) => {
          if (where.kind === "is_null" || where.kind === "is_not_null") {
            return [
              atom(cellsRel, [
                tableId,
                "R",
                column(where.column),
                where.kind === "is_null" ? 0 : 1,
                "_",
              ]),
            ];
          }
          if (where.kind !== "cmp") throw new Error("Expected atomic where condition");
          const raw = variable();
          return [
            atom(cellsRel, [tableId, "R", column(where.column), 1, raw]),
            ...comparison(where.op, raw, values.id(where.value)),
          ];
        });
        lines.push(rule(atom(baseRel, head), [...body, ...filters]));
      }
    }
  }

  const requestRelations: Map<string | typeof authorization, { name: string; arity: number }>[] =
    [];

  for (const [reqIndex, request] of bundle.requests.entries()) {
    const reqScoped = (name: string) =>
      bundle.requests.length === 1 ? scoped(name) : scoped(`r${reqIndex}_${name}`);
    const relations = new Map<string | typeof authorization, { name: string; arity: number }>();
    const rel = (name: string | typeof authorization) => relations.get(name)!.name;

    for (const [predicate, arity] of [
      ...bundle.declarations.predicates.map((p) => [p.name, p.argTypes.length] as const),
      ["allow", 3],
      ["deny", 3],
      [authorization, 3],
    ] as const) {
      if (relations.has(predicate)) continue;
      const name = reqScoped("p" + relations.size);
      relations.set(predicate, { name, arity });
      lines.push(declaration(name, arity));
    }

    // Seed request fact relations from shared base relations
    for (const [predicate, baseMeta] of baseRelations) {
      const vars = Array.from({ length: baseMeta.arity }, (_, i) => "B" + i);
      lines.push(rule(atom(rel(predicate), vars), [atom(baseMeta.name, vars)]));
    }

    // Add request-specific context facts
    for (const fact of request.contextFacts) {
      lines.push(
        rule(
          atom(
            rel(fact.relation ?? fact.predicate),
            fact.terms.map((v) => values.id(v)),
          ),
          [],
        ),
      );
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
            "typeName" in t && t.typeName ? [atom(typedRel, [args[i]!, typeId(t.typeName)])] : [],
          );
          const positive = atom(rel(condition.predicate), args);
          if (condition.kind === "atom") return [positive, ...guards];
          // Project away existential wildcards before negating the typed match.
          const name = reqScoped("neg" + fresh++);
          const bound = args.filter((_, i) => condition.terms[i]!.kind !== "wildcard");
          lines.push(
            declaration(name, bound.length),
            rule(atom(name, bound), [positive, ...guards]),
          );
          return ["!" + atom(name, bound)];
        });
        lines.push(rule(head, body));
      }
    }

    const triple = ["A", "B", "C"];
    if (relations.get("allow")!.arity === 3 && relations.get("deny")!.arity === 3)
      lines.push(
        rule(atom(rel(authorization), triple), [
          atom(rel("allow"), triple),
          "!" + atom(rel("deny"), triple),
        ]),
      );

    const outputRelations = new Map<
      string | typeof authorization,
      { name: string; arity: number }
    >();
    if (outputOnlyNeeded) {
      const needed = new Set<string | typeof authorization>();
      for (const op of request.operations) {
        if (op.kind === "query") needed.add(op.relation ?? op.predicate);
        else if (op.kind === "prove") needed.add(op.relation ?? op.predicate);
        else needed.add(authorization);
      }
      for (const [predicate, meta] of relations) {
        if (needed.has(predicate)) {
          outputRelations.set(predicate, meta);
          lines.push(".output " + meta.name);
        }
      }
    } else {
      for (const [predicate, meta] of relations) {
        outputRelations.set(predicate, meta);
        lines.push(".output " + meta.name);
      }
    }
    requestRelations.push(outputRelations);
  }

  // String ordering uses dense UTF-8 ranks; numeric measures retain native signed int64.
  const strings = values.entries
    .filter((v) => v.kind === "string")
    .sort((a, b) => Buffer.compare(Buffer.from(a.value), Buffer.from(b.value)));
  const ranks = new Map(strings.map((v, i) => [values.id(v), i]));
  for (const [id, value] of values.entries.entries()) {
    lines.push(rule(atom(typedRel, [id, typeId(valueType(value))]), []));
    const measure =
      value.kind === "int"
        ? BigInt(value.value).toString()
        : value.kind === "timestamptz"
          ? BigInt(value.epochMicros).toString()
          : value.kind === "string"
            ? ranks.get(id)
            : undefined;
    if (measure !== undefined)
      lines.push(rule(atom(orderedRel, [id, typeId(value.kind), measure]), []));
  }

  return { source: lines.join("\n") + "\n", values, requestRelations };
}

/** Lower one request into an isolated Soufflé program, including physical row projection. */
export function translate(
  bundle: SemanticBundle,
  request: BundleRequest,
  prefix = "",
  outputOnlyNeeded = false,
): Translation {
  const single = translateBundle({ ...bundle, requests: [request] }, prefix, outputOnlyNeeded);
  return {
    source: single.source,
    values: single.values,
    relations: single.requestRelations[0]!,
  };
}

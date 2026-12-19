import { matchesComparison, uniqueTuples } from "./canonical.js";
import type { GroundFact, GroundValue, SemanticBundle, WhereAst } from "./types.js";

function evalWhere(where: WhereAst, row: Record<string, GroundValue | null>): boolean {
  switch (where.kind) {
    case "and":
      return where.items.every((item) => evalWhere(item, row));
    case "or":
      return where.items.some((item) => evalWhere(item, row));
    case "is_null":
      return row[where.column] == null;
    case "is_not_null":
      return row[where.column] != null;
    case "cmp": {
      const cell = row[where.column];
      return cell != null && matchesComparison(where.op, cell, where.value);
    }
  }
}

/** Project nullable table rows into a duplicate-free set of ground facts. */
export function projectTables(bundle: SemanticBundle): GroundFact[] {
  const facts = new Map<string, GroundValue[][]>();
  for (const mapping of bundle.declarations.tables) {
    const tuples = facts.get(mapping.predicate) ?? [];
    facts.set(mapping.predicate, tuples);
    for (const table of bundle.physicalTables) {
      if (table.tableName !== mapping.tableName) continue;
      for (const row of table.rows) {
        if (mapping.where && !evalWhere(mapping.where, row)) continue;
        if (mapping.columns.some(({ column }) => row[column] == null)) continue;
        tuples.push(
          mapping.columns.map(({ column, termType }) => {
            const cell = row[column]!;
            if (bundle.declarations.entities.includes(termType)) {
              if (cell.kind === "string")
                return { kind: "identity", entityType: termType, id: cell.value };
              if (cell.kind === "identity")
                return { kind: "identity", entityType: termType, id: cell.id };
            }
            return cell;
          }),
        );
      }
    }
  }
  return [...facts].flatMap(([predicate, tuples]) =>
    uniqueTuples(tuples).map((terms) => ({ predicate, terms })),
  );
}

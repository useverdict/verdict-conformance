import type { Dialect } from "./shape.js";

export function analyzeExplain(
  explain: unknown,
  dialect: Dialect,
  lookups: Map<string, Set<string>>,
  aliases = new Map<string, string>(),
  declared?: { predicates: Map<string, Set<string>>; indexNames: Map<string, Map<string, string>> },
) {
  let scans = 0,
    indexed = 0,
    valid = true;
  function scan(name: string, condition: string, indexName?: string) {
    const table = lookups.has(name) ? name : (aliases.get(name) ?? name);
    const columns = lookups.get(table);
    if (!columns) return;
    scans++;
    const identifiers: string[] = condition.match(/[\w$]+/g) ?? [];
    const indexedColumn = indexName && declared?.indexNames.get(table)?.get(indexName);
    if (
      identifiers.some((id) => columns.has(id)) ||
      (indexedColumn &&
        declared?.predicates.get(table)?.has(indexedColumn) &&
        (!condition || identifiers.includes(indexedColumn))) ||
      (dialect === "sqlite" && identifiers.includes("rowid") && columns.has("id"))
    )
      indexed++;
  }
  function pg(node: unknown) {
    if (
      !node ||
      typeof node !== "object" ||
      !("Node Type" in node) ||
      typeof node["Node Type"] !== "string" ||
      !node["Node Type"].trim()
    ) {
      valid = false;
      return;
    }
    if ("Relation Name" in node && typeof node["Relation Name"] === "string") {
      const index = /^(Index Only Scan|Index Scan|Bitmap Heap Scan)$/.test(node["Node Type"]);
      const condition =
        index && "Index Cond" in node
          ? node["Index Cond"]
          : node["Node Type"] === "Bitmap Heap Scan" && "Recheck Cond" in node
            ? node["Recheck Cond"]
            : "";
      const children = "Plans" in node && Array.isArray(node.Plans) ? node.Plans : [];
      const access =
        node["Node Type"] === "Bitmap Heap Scan"
          ? children.find((child) => child?.["Node Type"] === "Bitmap Index Scan")
          : node;
      const indexName =
        index && typeof access?.["Index Name"] === "string" ? access["Index Name"] : undefined;
      scan(node["Relation Name"], typeof condition === "string" ? condition : "", indexName);
    }
    if ("Plans" in node) {
      if (Array.isArray(node.Plans)) node.Plans.forEach(pg);
      else valid = false;
    }
  }
  if (!Array.isArray(explain) || !explain.length) valid = false;
  else
    for (const row of explain) {
      if (dialect === "pg") {
        if (row && typeof row === "object" && "Plan" in row) pg(row.Plan);
        else valid = false;
      } else {
        const detail = typeof row === "string" ? row : Array.isArray(row) ? row[3] : row?.detail;
        if (typeof detail !== "string" || !detail.trim()) {
          valid = false;
          continue;
        }
        const match = /^(SCAN|SEARCH) (?:TABLE )?([^ ]+)/i.exec(detail);
        if (match) {
          const condition =
            detail.includes("(") &&
            match[1].toUpperCase() === "SEARCH" &&
            /USING (?:COVERING )?(?:INDEX|INTEGER PRIMARY KEY|PRIMARY KEY)\b/i.test(detail)
              ? detail.slice(detail.indexOf("(") + 1)
              : "";
          scan(match[2].replace(/^"|"$/g, ""), condition);
        } else if (
          !/^(?:SETUP|RECURSIVE STEP|(?:CORRELATED )?(?:EXISTS|IN|ROW VALUE) SUBQUERY|USE TEMP B-TREE|MATERIALIZE|CO-ROUTINE|COMPOUND QUERY|LEFT-MOST SUBQUERY|UNION|MERGE|INTERSECT|EXCEPT|(?:CORRELATED )?(?:SCALAR|LIST) SUBQUERY|MULTI-INDEX OR|INDEX \d+|BLOOM FILTER|LEFT|RIGHT|RIGHT-JOIN|CREATE AUTOMATIC INDEX)\b/i.test(
            detail,
          )
        )
          valid = false;
      }
    }
  return {
    ratio: scans ? indexed / scans : null,
    valid: valid && scans === indexed,
  };
}

/** Sum reported row counts once per plan node, including nested plans. */
export function sumActualRows(explain: unknown): number {
  function total(node: unknown): number {
    if (
      !node ||
      typeof node !== "object" ||
      !("Actual Rows" in node) ||
      typeof node["Actual Rows"] !== "number" ||
      !Number.isFinite(node["Actual Rows"]) ||
      node["Actual Rows"] < 0
    )
      throw new Error("Missing or invalid Actual Rows");
    const children = "Plans" in node ? node.Plans : [];
    if (!Array.isArray(children)) throw new Error("Invalid Plans");
    return children.reduce((sum, child) => sum + total(child), node["Actual Rows"]);
  }
  if (!Array.isArray(explain) || !explain.length)
    throw new Error("Expected analyzed PostgreSQL plans");
  return explain.reduce((sum, row) => sum + total(row?.Plan), 0);
}

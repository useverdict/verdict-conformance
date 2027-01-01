import { group, identifier, key, lex } from "./sql-lexer.js";
import type { Dialect, Part, Token } from "./sql-lexer.js";

export type Node = {
  kind:
    | "program"
    | "setup"
    | "select"
    | "with"
    | "cte"
    | "union"
    | "clause"
    | "projection"
    | "source"
    | "join"
    | "subquery"
    | "group"
    | "function"
    | "cast"
    | "collate"
    | "extract"
    | "column"
    | "wildcard"
    | "parameter"
    | "literal"
    | "operator";
  children: Node[];
  start: number;
  end: number;
  name?: string;
  alias?: string;
  qualifier?: string;
  path?: string[];
  materialization?: "MATERIALIZED" | "NOT MATERIALIZED";
  lateral?: boolean;
  columns?: string[];
  modifier?: string;
};
export type Program = Node & { sql: string; tokens: Token[] };

const clauses = new Set([
  "FROM",
  "WHERE",
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "WINDOW",
  "FOR",
]);
const joins = new Set(["JOIN", "LEFT", "RIGHT", "FULL", "INNER", "OUTER", "CROSS", "NATURAL"]);
const operators = new Set([
  "AND",
  "OR",
  "IS",
  "NOT",
  "IN",
  "LIKE",
  "BETWEEN",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "CASE",
  "EXISTS",
  "AS",
  "DISTINCT",
  "ALL",
  "NULL",
  "TRUE",
  "FALSE",
  "ASC",
  "DESC",
  "ON",
  "USING",
  "BY",
]);
const setup = new Set([
  "CREATE",
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "SET",
  "SAVEPOINT",
  "RELEASE",
  "ROLLBACK",
  "BEGIN",
  "COMMIT",
]);

export function parseSql(sql: string, dialect: Dialect): Program {
  const tokens = lex(sql, dialect);
  const parts = group(tokens);
  const children: Node[] = [];
  let start = 0;
  for (let i = 0; i <= parts.length; i++) {
    if (i < parts.length && key(parts[i]) !== ";") continue;
    const statement = parts.slice(start, i);
    start = i + 1;
    if (!statement.length) continue;
    if (setup.has(key(statement[0]))) {
      const query = statement.findIndex((p) => key(p) === "SELECT" || key(p) === "WITH");
      const body = query < 0 ? expressions(statement) : [parseQuery(statement.slice(query))];
      children.push(node("setup", statement, body, key(statement[0])));
    } else if (isQuery(statement)) children.push(parseQuery(statement));
    else if (children.length === 0 && (i === parts.length || i === parts.length - 1)) {
      // Inline authorization fragments are expressions in a caller's SELECT.
      const list = statement.some((p) => key(p) === ",");
      children.push(
        node("projection", statement, list ? projections(statement) : expressions(statement)),
      );
    } else throw new SyntaxError("Expected query at " + statement[0].start);
  }
  if (!children.length) throw new SyntaxError("Empty SQL");
  return { kind: "program", sql, tokens, children, start: 0, end: sql.length };
}

function node(kind: Node["kind"], parts: Part[], children: Node[] = [], name?: string): Node {
  if (!parts.length) throw new SyntaxError("Missing " + kind);
  return {
    kind,
    children,
    start: parts[0].start,
    end: parts.at(-1)!.end,
    ...(name === undefined ? {} : { name }),
  };
}

function isQuery(parts: Part[]): boolean {
  const first = parts[0];
  return (
    ["WITH", "SELECT", "VALUES"].includes(key(first)) ||
    (first?.kind === "group" && isQuery(first.items))
  );
}

function parseQuery(parts: Part[]): Node {
  if (!parts.length) throw new SyntaxError("Missing query");
  const children: Node[] = [];
  let start = 0;
  if (key(parts[0]) === "WITH") {
    const recursive = key(parts[1]) === "RECURSIVE";
    let i = recursive ? 2 : 1;
    const ctes: Node[] = [];
    for (;;) {
      const begin = i;
      const name = identifier(parts[i++]);
      if (!name) throw new SyntaxError("Missing CTE name");
      const columns = columnList(parts[i]);
      if (columns) i++;
      if (key(parts[i++]) !== "AS") throw new SyntaxError("Missing CTE AS");
      const materialization =
        key(parts[i]) === "NOT" && key(parts[i + 1]) === "MATERIALIZED"
          ? "NOT MATERIALIZED"
          : key(parts[i]) === "MATERIALIZED"
            ? "MATERIALIZED"
            : undefined;
      if (materialization === "NOT MATERIALIZED") i++;
      if (key(parts[i]) === "MATERIALIZED") i++;
      const body = parts[i++];
      if (body?.kind !== "group") throw new SyntaxError("Missing CTE query");
      ctes.push({
        ...node("cte", parts.slice(begin, i), [subquery(body)], name),
        materialization,
        columns,
      });
      if (key(parts[i]) !== ",") break;
      i++;
    }
    children.push(node("with", parts.slice(0, i), ctes, recursive ? "RECURSIVE" : "WITH"));
    start = i;
  }
  for (let i = start; i <= parts.length; i++) {
    const op = key(parts[i]);
    if (i < parts.length && !["UNION", "INTERSECT", "EXCEPT"].includes(op)) continue;
    const branch = parts.slice(start, i);
    const first = branch[0];
    if (first?.kind === "group" && branch.length === 1) children.push(subquery(first));
    else children.push(select(branch));
    if (i < parts.length) {
      const modifier = key(parts[i + 1]);
      const end = i + (modifier === "ALL" || modifier === "DISTINCT" ? 2 : 1);
      children.push({
        ...node("union", parts.slice(i, end), [], op),
        modifier: end > i + 1 ? modifier : undefined,
      });
      start = end;
      i = end - 1;
    }
  }
  return node("select", parts, children, "query");
}

function subquery(part: Extract<Part, { kind: "group" }>) {
  return node("subquery", [part], [parseQuery(part.items)]);
}

function select(parts: Part[]) {
  const command = key(parts[0]);
  if (command === "VALUES") return node("select", parts, expressions(parts.slice(1)), command);
  if (command !== "SELECT") throw new SyntaxError("Expected SELECT");
  const children: Node[] = [];
  let start = 0;
  for (let i = 1; i <= parts.length; i++) {
    if (i < parts.length && !clauses.has(key(parts[i]))) continue;
    const clause = parts.slice(start, i);
    const name = key(clause[0]);
    let offset = 1;
    if (name === "SELECT" && ["DISTINCT", "ALL"].includes(key(clause[1]))) offset++;
    if (["ORDER", "GROUP"].includes(name)) {
      if (key(clause[1]) !== "BY") throw new SyntaxError("Missing BY");
      offset++;
    }
    const body = clause.slice(offset);
    if (!body.length) throw new SyntaxError("Empty " + name);
    const nodes =
      name === "SELECT" ? projections(body) : name === "FROM" ? sources(body) : expressions(body);
    children.push(node("clause", clause, nodes, name));
    start = i;
  }
  return node(
    "select",
    parts,
    children,
    ["DISTINCT", "ALL"].includes(key(parts[1])) ? key(parts[1]) : command,
  );
}

function projections(parts: Part[]) {
  const result: Node[] = [];
  let start = 0;
  for (let i = 0; i <= parts.length; i++) {
    if (i < parts.length && key(parts[i]) !== ",") continue;
    const column = parts.slice(start, i);
    const explicit = key(column.at(-2)) === "AS";
    const last = column.at(-1);
    const previous = column.at(-2);
    const implicit =
      column.length > 1 &&
      identifier(last) &&
      !operators.has(key(last)) &&
      previous?.kind !== "symbol" &&
      !operators.has(key(previous)) &&
      key(previous) !== "COLLATE" &&
      key(previous) !== "::";
    const alias = explicit || implicit ? identifier(last) : undefined;
    if (explicit && !alias) throw new SyntaxError("Missing projection alias");
    const body = column.slice(0, alias ? (explicit ? -2 : -1) : undefined);
    if (!body.length) throw new SyntaxError("Missing projection");
    result.push({ ...node("projection", column, expressions(body)), alias });
    start = i + 1;
  }
  return result;
}

function typeSuffix(part: Part): string {
  if (part.kind === "group") return "(" + part.items.map(typeSuffix).join("") + ")";
  return part.kind === "word" ? " " + part.text : part.text;
}

function columnList(part: Part | undefined) {
  if (part?.kind !== "group") return;
  return part.items.filter((p) => key(p) !== ",").map((p) => identifier(p)!);
}

function sources(parts: Part[]) {
  const nodes: Node[] = [];
  let i = 0;
  while (i < parts.length) {
    const start = i;
    if (key(parts[i]) === "LATERAL") i++;
    const sourceStart = i;
    const first = parts[i];
    const name = identifier(first);
    if (!name && first?.kind !== "group") throw new SyntaxError("Expected source");
    i++;
    while (key(parts[i]) === "." && identifier(parts[i + 1])) i += 2;
    const table = identifier(parts[i - 1]);
    if (name && parts[i]?.kind === "group") i++;
    const body =
      first.kind === "group" && !isQuery(first.items)
        ? [node("group", [first], sources(first.items))]
        : expressions(parts.slice(sourceStart, i));
    const explicit = key(parts[i]) === "AS";
    if (explicit) i++;
    const alias = identifier(parts[i]);
    const hasAlias =
      !!alias &&
      (explicit || (!joins.has(key(parts[i])) && !["ON", "USING"].includes(key(parts[i]))));
    if (explicit && !hasAlias) throw new SyntaxError("Missing source alias");
    let columns: string[] | undefined;
    if (hasAlias) {
      i++;
      columns = columnList(parts[i]);
      if (columns) i++;
    }
    nodes.push({
      ...node(
        "source",
        parts.slice(start, i),
        body,
        body[0]?.kind === "column" ? table : undefined,
      ),
      alias: hasAlias ? alias : undefined,
      lateral: key(parts[start]) === "LATERAL",
      columns,
    });
    const predicate = i;
    if (["ON", "USING"].includes(key(parts[i]))) {
      while (i < parts.length && !joins.has(key(parts[i])) && key(parts[i]) !== ",") i++;
      nodes.push(
        node(
          "clause",
          parts.slice(predicate, i),
          expressions(parts.slice(predicate + 1, i)),
          key(parts[predicate]),
        ),
      );
    }
    if (i === parts.length) break;
    const join = i;
    if (key(parts[i]) === ",") i++;
    else {
      while (joins.has(key(parts[i])) && key(parts[i]) !== "JOIN") i++;
      if (key(parts[i++]) !== "JOIN") throw new SyntaxError("Expected JOIN");
    }
    if (i === parts.length) throw new SyntaxError("Missing joined source");
    nodes.push(node("join", parts.slice(join, i), [], parts.slice(join, i).map(key).join(" ")));
  }
  return nodes;
}

function expressions(parts: Part[]): Node[] {
  const tail = key(parts.at(-1));
  if (
    [
      "+",
      "-",
      "/",
      "%",
      "=",
      "<>",
      "!=",
      "<",
      ">",
      "<=",
      ">=",
      "||",
      "AND",
      "OR",
      "IS",
      "IN",
      "LIKE",
      "BETWEEN",
      "NOT",
      ".",
    ].includes(tail)
  )
    throw new SyntaxError("Missing operand for " + tail);
  const result: Node[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const word = key(part);
    const name = identifier(part);
    if (part.kind === "group") {
      result.push(
        isQuery(part.items) ? subquery(part) : node("group", [part], expressions(part.items)),
      );
    } else if (word === "::" || word === "COLLATE" || word === "#>>") {
      const left = result.pop();
      const right = parts[++i];
      const operand = i;
      if (!left || !right) throw new SyntaxError("Missing operand for " + word);
      if (word === "#>>") {
        result.push({
          ...node(
            "extract",
            [right],
            [left, ...expressions([right])],
            right.kind === "literal" ? stringValue(right.text) : undefined,
          ),
          start: left.start,
        });
        continue;
      }
      const type = identifier(right);
      if (!type) throw new SyntaxError("Missing type or collation");
      let suffix = type;
      if (
        word === "::" &&
        type === "timestamp" &&
        parts
          .slice(i + 1, i + 4)
          .map(key)
          .join(" ") === "WITH TIME ZONE"
      ) {
        suffix += " with time zone";
        i += 3;
      }
      while (key(parts[i + 1]) === "[" && key(parts[i + 2]) === "]") {
        suffix += "[]";
        i += 2;
      }
      result.push({
        ...node(word === "::" ? "cast" : "collate", parts.slice(operand, i + 1), [left], suffix),
        start: left.start,
      });
    } else if (name && !operators.has(word)) {
      const start = i;
      while (key(parts[i + 1]) === "." && (identifier(parts[i + 2]) || key(parts[i + 2]) === "*"))
        i += 2;
      const last = identifier(parts[i]) ?? "*";
      const args = parts[i + 1];
      if (args?.kind === "group") {
        i++;
        if (word === "CAST") {
          const as = args.items.findIndex((p) => key(p) === "AS");
          const type = identifier(args.items[as + 1]);
          if (as < 1 || !type) throw new SyntaxError("Invalid CAST");
          const suffix = args.items.slice(as + 2);
          if (
            suffix.some(
              (p) =>
                p.kind === "parameter" ||
                (p.kind === "group" &&
                  p.items.some((item) => item.kind !== "literal" && key(item) !== ",")) ||
                (p.kind === "symbol" && !["[", "]", "."].includes(key(p))),
            ) ||
            suffix.some(
              (p) =>
                p.kind === "word" &&
                !["PRECISION", "VARYING", "WITH", "WITHOUT", "TIME", "ZONE"].includes(key(p)),
            )
          )
            throw new SyntaxError("Invalid CAST type");
          result.push(
            node(
              "cast",
              parts.slice(start, i + 1),
              expressions(args.items.slice(0, as)),
              type + suffix.map(typeSuffix).join(""),
            ),
          );
        } else
          result.push(node("function", parts.slice(start, i + 1), expressions(args.items), last));
      } else
        result.push({
          ...node(
            key(parts[i]) === "*" ? "wildcard" : "column",
            parts.slice(start, i + 1),
            [],
            last,
          ),
          path:
            i > start
              ? parts
                  .slice(start, i + 1)
                  .filter((p) => key(p) !== ".")
                  .map((p) => identifier(p) ?? "*")
              : undefined,
          qualifier: i > start ? identifier(parts[i - 2]) : undefined,
        });
    } else if (part.kind === "parameter") result.push(node("parameter", [part], [], part.text));
    else if (part.kind === "literal") result.push(node("literal", [part], [], part.text));
    else result.push(node("operator", [part], [], word));
  }
  return result;
}

function stringValue(text: string) {
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (text.startsWith("$")) {
    const length = text.indexOf("$", 1) + 1;
    return text.slice(length, -length);
  }
  return text;
}

/** Find unqualified CTE references without crossing a nested declaration of the same name. */
export function collectReferences(
  node: Node,
  refs: string[],
  key: (name: string) => string,
  shadowed = new Set<string>(),
) {
  if (node.kind === "select" && node.children[0]?.kind === "with")
    shadowed = new Set([...shadowed, ...node.children[0].children.map((c) => key(c.name!))]);
  if (
    node.kind === "source" &&
    node.name &&
    !node.children[0].qualifier &&
    !shadowed.has(key(node.name))
  )
    refs.push(key(node.name));
  for (const child of node.children) collectReferences(child, refs, key, shadowed);
}

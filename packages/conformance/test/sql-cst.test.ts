import { expect, test } from "vitest";
import { analyzeSql, parseSql, scenarios } from "../src/index.js";

function inspect(sql: string, dialect: "pg" | "sqlite", paramCount: number) {
  const bundle = scenarios(dialect).find((b) => b.seed === "project-roles")!;
  for (const table of bundle.physicalTables)
    for (const column of table.columns) if (column.name === "actor_id") column.sqlType = "integer";
  const request = bundle.requests[0];
  return analyzeSql(bundle, request, request.operations[0], { sql: [sql], paramCount }, dialect);
}

test("quoted SQL and nested comments cannot introduce phantom parameters or wrappers", () => {
  const sql = `/* SELECT /* to_jsonb(x) */ $9 */ SELECT $1::uuid[], 'it''s $2', $q$UNION #>> '{}' $3$q$, "FROM" FROM project_roles -- $7`;
  const tree = parseSql(sql, "pg");
  expect(tree.tokens.filter((t) => t.kind === "parameter").map((t) => t.text)).toEqual(["$1"]);
  expect(inspect(sql, "pg", 1).failures).toEqual([]);
  expect(inspect("SELECT 1; SELECT $1; SELECT $1", "pg", 2).failures).toEqual([]);
});

test("lateral sources and casts preserve aliases across nested queries", () => {
  const result = inspect(
    `SELECT q.* FROM (SELECT CAST(r.actor_id AS TEXT) AS id FROM project_roles r CROSS JOIN LATERAL unnest($1::uuid[]) AS u(id)) q`,
    "pg",
    1,
  );
  expect(result.vector).toMatchObject({ joinCount: 1, maxSubqueryDepth: 1, typedColTextCasts: 1 });
  expect(result.failures).toEqual(["identity", "native"]);
});

test("SQLite parameter numbering and quoted names survive JSON input staging", () => {
  const result = inspect(
    `WITH candidates AS (SELECT value FROM json_each(?2)) SELECT [r].[actor_id] COLLATE BINARY FROM [project_roles] [r] JOIN candidates c ON c.value=r.actor_id WHERE r.c1=? AND r.actor_id=?2`,
    "sqlite",
    3,
  );
  expect(result.vector).toMatchObject({
    nonRecursiveCteCount: 0,
    joinCount: 1,
    maxSubqueryDepth: 1,
  });
  expect(result.failures).toEqual([]);
});

test("snapshot metadata separates transaction setup and query statements", () => {
  const sql = `SAVEPOINT chunk
-- Parameters: []
SELECT 1
-- Parameters: []
RELEASE SAVEPOINT chunk`;
  expect(parseSql(sql, "pg").children.map((n) => n.kind)).toEqual(["setup", "select", "setup"]);
});

test("incomplete queries and unterminated tokens fail closed", () => {
  for (const sql of [
    "SELECT * FROM",
    "SELECT (1",
    "SELECT 'x",
    "SELECT 1 UNION ALL",
    "WITH x AS (SELECT 1)",
    "SELECT CAST(x)",
    "SELECT 1 /*",
    "SELECT $1 +",
    "SELECT CAST(1 AS TEXT ?1)",
  ]) {
    expect(() => parseSql(sql, "pg")).toThrow(SyntaxError);
  }
});

test("grouped joins and nested alias shadowing retain typed column provenance", () => {
  const grouped = inspect(
    "SELECT CAST(t.actor_id AS TEXT) FROM (project_roles t JOIN other o ON t.actor_id = o.actor_id)",
    "pg",
    0,
  );
  expect(grouped.vector).toMatchObject({ joinCount: 1, typedColTextCasts: 1 });
  const nested = inspect(
    "SELECT t.actor_id::text FROM project_roles t WHERE EXISTS (SELECT 1 FROM other t)",
    "pg",
    0,
  );
  expect(nested.vector.typedColTextCasts).toBe(1);
});
test("quoted star and SELECT ALL are distinct from an identity projection", () => {
  for (const sql of [
    'SELECT "a"."*" FROM (SELECT 1 AS "*") AS "a"',
    "SELECT ALL a.* FROM (SELECT 1) a",
  ])
    expect(inspect(sql, "pg", 0).failures).not.toContain("identity");
});
test("dollar-quoted empty JSON paths count as boxed extraction", () => {
  expect(inspect("SELECT 'x'::jsonb #>> $${}$$", "pg", 0).failures).toContain("native");
});

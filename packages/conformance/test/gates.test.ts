import { expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateBundle } from "@useverdict/oracle";
import {
  analyzeSql,
  analyzeExplain,
  scenarios,
  parseScenarioPolicy,
  validateTelemetry,
  Gates,
  diffShapeVectors,
} from "../src/index.js";
import type { TargetRequestResult } from "../src/index.js";

function scenario(name = "project-roles") {
  const recursive = name !== "project-roles";
  const tableName = recursive ? "ancestry_rows" : "role_rows";
  const policy = recursive
    ? `@database("postgres")
    @table("ancestry_rows", c0:"text", c1:"text") declare parent(Document,Document);
    ancestor(d,p) if parent(d,p);
    ancestor(d,p) if parent(d,m) and ancestor(m,p);
    @table("grants", id:"text") declare active(User);
    allow(u,"read",d) if active(u) and ancestor(d, Document:p);`
    : `@database("postgres")
    @table("role_rows", c0:"text", c1:"text", c2:"text") declare role(User,Document,string);
    allow(u,"read",d) if role(u,d,_);`;
  const actor = { kind: "identity" as const, entityType: "User", id: "u" };
  const resource = { kind: "identity" as const, entityType: "Document", id: "d" };
  const second = { ...resource, id: "p" };
  const candidates = [resource, second];
  const base = { actor, action: "read" };
  const columns = ["c0", "c1", ...(recursive ? [] : ["c2"])];
  const bundle = parseScenarioPolicy(policy, {
    seed: name,
    physicalTables: [
      {
        tableName,
        columns: columns.map((name) => ({ name, sqlType: "text", nullable: false })),
        indexes: columns.map((column) => ({
          name: "idx_" + column,
          method: "btree",
          columns: [column],
        })),
        rows: [
          recursive
            ? { c0: resource, c1: second }
            : { c0: actor, c1: resource, c2: { kind: "string", value: "editor" } },
        ],
      },
      ...(recursive
        ? [
            {
              tableName: "grants",
              columns: [{ name: "id", sqlType: "text", nullable: false }],
              rows: [{ id: actor }],
            },
          ]
        : []),
    ],
    requests: [
      {
        id: "request",
        runtimeBindings: {},
        contextFacts: [],
        operations: [
          { id: "authorize", kind: "authorize", ...base, resource },
          { id: "filter", kind: "filter", ...base, candidates },
          { id: "enumerate", kind: "enumerate", ...base, resourceType: "Document" },
          {
            id: "exists",
            kind: "sql.exists",
            ...base,
            candidateDomain: candidates,
            correlated: true,
          },
          {
            id: "ids",
            kind: "sql.enumerate",
            ...base,
            candidateDomain: candidates,
            resourceType: "Document",
          },
          {
            id: "query",
            kind: "query",
            predicate: recursive ? "parent" : "role",
            args: recursive
              ? [{ bound: resource }, { free: "v" }]
              : [{ bound: actor }, { free: "v" }, { free: "name" }],
          },
        ],
      },
    ],
  });
  const request = bundle.requests[0];
  return {
    bundle,
    request,
    check: (sql: string, paramCount = 0) =>
      analyzeSql(bundle, request, request.operations[0], { sql: [sql], paramCount }, "pg"),
  };
}
test("CST gates distinguish native columns, parameters and identity wrappers", () => {
  const { bundle, check } = scenario();
  bundle.physicalTables[0].columns[0].sqlType = "uuid";
  const result = check(
    `SELECT a.* FROM (SELECT t.c0 COLLATE "C"::text, to_jsonb(t.c0) #>> '{}' AS t0_tag FROM role_rows t WHERE t.c0=$1::uuid) AS a`,
    1,
  );
  expect(result.failures).toEqual(["identity", "native"]);
  expect(result.vector.typedColTextCasts).toBe(1);
  expect(result.vector.boxedTermOps).toBe(3);
  const other = check(
    "SELECT DISTINCT a.* FROM (SELECT $1::text, 'to_jsonb(x)' FROM role_rows) AS a",
    1,
  );
  expect(other.failures).toEqual([]);
  expect(diffShapeVectors(result.vector, other.vector).map((d) => d.key)).toEqual([
    "sqlBytes",
    "wrapperSelects",
    "boxedTermOps",
    "typedColTextCasts",
  ]);
  expect(check("WITH x AS (SELECT 1) SELECT * FROM x").failures).toContain("cte");
  expect(check("WITH x AS (SELECT * FROM unnest($1::uuid[])) SELECT * FROM x", 1).failures).toEqual(
    [],
  );
});
test("reachable recursion requires a cyclic CTE and static literals consume no slots", () => {
  const { bundle, request, check } = scenario("nested-folders");
  expect(check("WITH RECURSIVE x AS (SELECT 1) SELECT * FROM x").failures).toContain("recursion");
  expect(
    check("WITH RECURSIVE r AS (SELECT 1 UNION ALL SELECT x FROM r) SELECT 1").failures,
  ).toContain("recursion");
  expect(
    check("WITH RECURSIVE r AS (SELECT 1 UNION ALL SELECT x FROM R) SELECT * FROM r").failures,
  ).toEqual([]);
  const result = check("WITH RECURSIVE r AS (SELECT 1 UNION ALL SELECT x FROM r) SELECT * FROM r");
  expect(result.failures).toEqual([]);
  expect(result.vector.recursiveCteCount).toBe(1);
  expect(result.vector.unionBranchCount).toBe(2);
  const query = request.operations.at(-1)!;
  if (query.kind !== "query") throw Error("Missing query");
  query.args[0] = { free: "actor" };
  const free = analyzeSql(
    bundle,
    request,
    query,
    {
      sql: ["SELECT * FROM grant_rows WHERE c0=?1 COLLATE BINARY"],
      paramCount: 1,
      explain: ["SCAN grant_rows"],
    },
    "sqlite",
  );
  expect(free.failures).toEqual(["binds"]);
  expect(free.vector.indexScanRatio).toBeNull();
});
test("index scans must constrain the mapped lookup column", () => {
  const lookups = new Map([["members", new Set(["user_id"])]]);
  const plan = (cond: string) => [
    { Plan: { "Node Type": "Index Scan", "Relation Name": "members", "Index Cond": cond } },
  ];
  expect(analyzeExplain(plan("(user_id = $1)"), "pg", lookups).valid).toBe(true);
  expect(analyzeExplain(plan("(other = $1)"), "pg", lookups).valid).toBe(false);
  expect(
    analyzeExplain(
      ["SEARCH m USING COVERING INDEX idx (user_id=?)"],
      "sqlite",
      lookups,
      new Map([["m", "members"]]),
    ).valid,
  ).toBe(true);
  expect(analyzeExplain(["SCAN members USING INDEX idx"], "sqlite", lookups).valid).toBe(false);
  expect(
    analyzeExplain(
      ["CO-ROUTINE walk", "SETUP", "SCAN CONSTANT ROW", "RECURSIVE STEP", "SCAN walk"],
      "sqlite",
      lookups,
    ).valid,
  ).toBe(true);
  expect(analyzeExplain([{ Plan: { "Node Type": "Result" } }], "pg", lookups).valid).toBe(true);
  expect(analyzeExplain(["invalid"], "sqlite", new Map()).valid).toBe(false);
});
test("baseline accepts matching failures and rejects stale or different failures", () => {
  const { bundle } = scenario();
  const gates = new Gates("scenarios-pg", "pg", ["sdk"], {});
  const entry = {
    target: "sdk",
    suite: "scenarios-pg",
    seed_or_scenario: bundle.seed,
    check_id: "request/authorize/semantic",
  };
  gates.entries.push(entry);
  const requests = evaluateBundle(bundle);
  requests[0].operations[0].result = { kind: "boolean", value: false };
  gates.evaluate("sdk", bundle, { ok: true, id: bundle.seed, requests });
  expect(gates.finish().fatal).toBe(false);
  const stale = new Gates("scenarios-pg", "pg", ["sdk"], {});
  stale.entries.push(entry);
  stale.evaluate("sdk", bundle, { ok: true, id: bundle.seed, requests: evaluateBundle(bundle) });
  expect(stale.finish().issues[0]).toContain("stale");
  const crash = new Gates("scenarios-pg", "pg", ["sdk"], {});
  crash.entries.push(entry);
  crash.evaluate("sdk", bundle, {
    ok: false,
    id: bundle.seed,
    error: { code: "CRASH", message: "failed" },
  });
  expect(crash.finish().fatal).toBe(true);
});

test("completion checks only evaluated target and seed pairs unless replaying", () => {
  const { bundle } = scenario();
  const entry = {
    target: "sdk",
    suite: "scenarios-pg",
    seed_or_scenario: bundle.seed,
    check_id: "error/EVALUATION_ERROR",
  };
  const run = (replayBaseline: boolean) => {
    const gates = new Gates("scenarios-pg", "pg", ["sdk", "other"], { replayBaseline });
    gates.entries.push(
      entry,
      { ...entry, check_id: "request/authorize/parse" },
      { ...entry, check_id: "skip-budget" },
      { ...entry, target: "other" },
      { ...entry, seed_or_scenario: "outside" },
    );
    gates.evaluate("sdk", bundle, { ok: true, id: bundle.seed, requests: evaluateBundle(bundle) });
    return gates.finish().issues;
  };
  expect(run(false)).toEqual([
    expect.stringContaining("skip-budget stale baseline"),
    expect.stringContaining("error/EVALUATION_ERROR"),
    expect.stringContaining("request/authorize/parse"),
  ]);
  expect(run(true)).toEqual([
    ...run(false),
    expect.stringContaining("other"),
    expect.stringContaining("outside"),
  ]);
});

test("a new worker error fails on an evaluated seed", () => {
  const { bundle } = scenario();
  const gates = new Gates("scenarios-pg", "pg", ["sdk"], {});
  gates.evaluate("sdk", bundle, {
    ok: false,
    id: bundle.seed,
    error: { code: "CRASH", message: "failed" },
  });
  expect(gates.finish().issues).toEqual([expect.stringContaining("error/CRASH")]);
});

test("required telemetry distinguishes a static decision from malformed statements", () => {
  const { bundle } = scenario();
  const requests: TargetRequestResult[] = evaluateBundle(bundle);
  expect(() => validateTelemetry(requests, false)).not.toThrow();
  expect(() => validateTelemetry(requests, true)).toThrow();
  const telemetry = { sql: [], paramCount: 0, explain: [] };
  requests[0].operations[0].telemetry = telemetry;
  expect(() => validateTelemetry(requests, false)).not.toThrow();
  const recursive = scenario("nested-folders");
  expect(
    analyzeSql(
      recursive.bundle,
      recursive.request,
      recursive.request.operations[0],
      telemetry,
      "pg",
    ).failures,
  ).toEqual([]);
  requests[0].operations[0].telemetry = { sql: [], paramCount: 0, explain: ["garbage"] };
  expect(() => validateTelemetry(requests, false)).toThrow();
  requests[0].operations[0].telemetry = { sql: [], paramCount: 1 };
  expect(() => validateTelemetry(requests, false)).toThrow();
  requests[0].operations[0].telemetry = { sql: [" "], paramCount: 0 };
  expect(() => validateTelemetry(requests, false)).toThrow();
});
test("both scenario dialects exercise literal filtering and recursive reachability", () => {
  for (const dialect of ["pg", "sqlite"] as const) {
    const corpus = scenarios(dialect);
    expect(corpus.length).toBe(19);
    for (const bundle of corpus) {
      for (const mapping of bundle.declarations.tables) {
        const table = bundle.physicalTables.find((t) => t.tableName === mapping.tableName)!;
        for (const column of mapping.columns)
          expect(table.indexes?.some((i) => i.columns[0] === column.column)).toBe(true);
      }
      expect(evaluateBundle(bundle)).toHaveLength(bundle.requests.length);
    }
  }
});

test("a complete manifest rejects unknown baseline targets while partial runs stay scoped", () => {
  const dir = mkdtempSync(join(tmpdir(), "targets-"));
  const baseline = join(dir, "baseline.json");
  const manifest = join(dir, "manifest.json");
  try {
    writeFileSync(
      manifest,
      JSON.stringify({
        targets: ["one", "two"].map((target) => ({ target, dialect: "pg", skipped: 0 })),
      }),
    );
    writeFileSync(
      baseline,
      JSON.stringify([
        { target: "typo", suite: "level2-pg", seed_or_scenario: "level2-0", check_id: "semantic" },
      ]),
    );
    const options = { baseline, manifest };
    expect(new Gates("level2-pg", "pg", ["one"], options).entries).toEqual([]);
    expect(() => new Gates("level2-pg", "pg", ["one", "two"], options)).toThrow(
      "Unknown baseline target typo",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a manifest pins partial skips and requires telemetry even without the CLI flag", () => {
  const { bundle } = scenario();
  const dir = mkdtempSync(join(tmpdir(), "manifest-"));
  const manifest = join(dir, "manifest.json");
  try {
    writeFileSync(
      manifest,
      JSON.stringify({
        targets: [
          {
            target: "sdk",
            dialect: "pg",
            skipped: 0,
            minVerifiedInlineOperations: 2,
            skipReasons: ["mixed-storage-authorized-ids"],
            requireTelemetry: true,
            capabilities: { "inline-sql": "deferred" },
          },
        ],
      }),
    );
    const gates = new Gates("scenarios-pg", "pg", ["sdk"], { manifest });
    const invalid = new Gates("scenarios-pg", "pg", ["sdk"], { manifest });
    const wrong: TargetRequestResult[] = evaluateBundle(bundle);
    wrong[0].operations[3].result = { kind: "unsupported", reason: "mixed-storage-authorized-ids" };
    invalid.evaluate("sdk", bundle, { ok: true, id: bundle.seed, requests: wrong });
    expect(invalid.finish().issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("exists/unsupported"),
        expect.stringContaining("minVerifiedInlineOperations"),
      ]),
    );
    const requests: TargetRequestResult[] = evaluateBundle(bundle);
    requests[0].operations[3].result = { kind: "unsupported", reason: "deferred" };
    gates.evaluate("sdk", bundle, { ok: true, id: bundle.seed, requests });
    const result = gates.finish();
    expect(result.skipped.sdk).toBe(1);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("skip-budget"),
        expect.stringContaining("request/authorize/telemetry"),
      ]),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("a second statement cannot hide a spurious recursive keyword", () => {
  const { bundle, request } = scenario("folder-access");
  const result = analyzeSql(
    bundle,
    request,
    request.operations[0],
    {
      sql: [
        "WITH RECURSIVE x AS (SELECT 1) SELECT * FROM x",
        "WITH RECURSIVE r AS (SELECT 1 UNION SELECT * FROM r) SELECT * FROM r",
      ],
      paramCount: 0,
    },
    "pg",
  );
  expect(result.failures).toContain("recursion");
});

test("proof gates follow the goal predicate and verify the witness", () => {
  const { bundle, request } = scenario("nested-folders");
  const fact = {
    predicate: "parent",
    terms: Object.values(
      bundle.physicalTables.find((t) => t.tableName === "ancestry_rows")!.rows[0],
    ),
  };
  const goal = { id: "proof", kind: "prove" as const, ...fact };
  request.operations = [goal];
  const requests = evaluateBundle(bundle);
  const output: TargetRequestResult["operations"][number] = requests[0].operations[0];
  output.result = { kind: "proof", value: true, steps: [fact] };
  output.telemetry = { sql: ["SELECT 1"], paramCount: 0 };
  const verify = () => {
    const gates = new Gates("scenarios-pg", "pg", ["sdk"], {});
    gates.evaluate("sdk", bundle, { ok: true, id: bundle.seed, requests });
    return gates.finish().issues;
  };
  expect(verify()).toEqual([]);
  output.result = { kind: "proof", value: true, steps: [] };
  expect(verify()).toEqual([expect.stringContaining("proof/semantic")]);
});

test("a different diagnostic with the same worker code fails the baseline", () => {
  const { bundle } = scenario();
  const gates = new Gates("scenarios-pg", "pg", ["sdk"], {});
  gates.entries.push({
    target: "sdk",
    suite: "scenarios-pg",
    seed_or_scenario: bundle.seed,
    check_id: "error/EVALUATION_ERROR",
    message: "expected diagnostic",
  });
  gates.evaluate("sdk", bundle, {
    id: bundle.seed,
    ok: false,
    error: { code: "EVALUATION_ERROR", message: "another diagnostic" },
  });
  expect(gates.finish().fatal).toBe(true);
});

test("a stale response-shape baseline fails the seed score", () => {
  const { bundle } = scenario();
  const gates = new Gates("scenarios-pg", "pg", ["sdk"], {});
  gates.entries.push({
    target: "sdk",
    suite: "scenarios-pg",
    seed_or_scenario: bundle.seed,
    check_id: "semantic",
  });
  expect(
    gates.evaluate("sdk", bundle, { ok: true, id: bundle.seed, requests: evaluateBundle(bundle) }),
  ).toBe("failed");
});

test("only indexed leading lookup columns require a sargable scan", () => {
  const { bundle, request } = scenario();
  const table = bundle.physicalTables[0];
  const scan = () =>
    analyzeSql(
      bundle,
      request,
      request.operations[0],
      {
        sql: ["SELECT * FROM role_rows"],
        paramCount: 0,
        explain: [{ Plan: { "Node Type": "Seq Scan", "Relation Name": "role_rows" } }],
      },
      "pg",
    ).failures;
  table.indexes = [];
  expect(scan()).toEqual([]);
  table.indexes = [{ name: "idx", method: "btree", columns: ["c2", "c0"] }];
  expect(scan()).toEqual([]);
  table.indexes[0].columns.reverse();
  expect(scan()).toEqual(["explain"]);
});
test("host VALUES and repeated statements account for paired and candidate binds", () => {
  const { bundle, request } = scenario();
  const op = request.operations[3];
  if (op.kind !== "sql.exists") throw Error("Expected exists");
  const actor = op.actor;
  op.pairs = op.candidateDomain.map((resource) => [actor, resource]);
  op.fragments = [{ action: "read" }, { action: "write" }];
  const sql =
    "WITH pairs(i,a,r) AS (VALUES (0,$1::text,$2::text),(1,$3::text,$4::text)) SELECT * FROM pairs";
  expect(
    analyzeSql(bundle, request, op, { sql: [sql, sql], paramCount: 8 }, "pg").failures,
  ).toEqual([]);
  const enumerate = request.operations[4];
  expect(
    analyzeSql(bundle, request, enumerate, { sql: ["SELECT $1,$2,$3,$4"], paramCount: 4 }, "pg")
      .failures,
  ).toEqual([]);
});
test("nested walk shares its base without counting a second recursive cycle", () => {
  const { check } = scenario("nested-folders");
  const result = check(
    "WITH RECURSIVE parent AS NOT MATERIALIZED (SELECT * FROM ancestry_rows), ancestry AS (WITH RECURSIVE walk AS (SELECT * FROM parent UNION SELECT p.* FROM walk JOIN parent p ON p.c0=walk.c1) SELECT * FROM walk) SELECT * FROM ancestry",
  );
  expect(result.failures).toEqual([]);
  expect(result.vector.recursiveCteCount).toBe(1);
});
test("deductive tagged tables do not imply homogeneous physical storage", () => {
  const { bundle, check } = scenario();
  bundle.level = "deductive";
  bundle.declarations.tables = [];
  bundle.physicalTables = [];
  expect(check("SELECT to_jsonb(c0) FROM facts").failures).toEqual([]);
});

test("statement budgets and typed storage use parsed inputs", () => {
  const { check, bundle, request } = scenario();
  expect(check("SELECT $1,$2,$3,$4; SELECT 1", 4).failures).toContain("binds");
  expect(check("WITH x AS (VALUES (1)) SELECT * FROM x").failures).toContain("cte");
  const filter = request.operations[1];
  expect(
    analyzeSql(
      bundle,
      request,
      filter,
      { sql: ["SELECT 't0_typeCode',?1,?2,?3,?4,?5,?6"], paramCount: 6 },
      "sqlite",
    ).failures,
  ).toContain("binds");
  expect(
    check(
      "SELECT a.t0_tag FROM role_rows a WHERE EXISTS (SELECT 1 FROM (SELECT NULL WHERE FALSE) a)",
    ).failures,
  ).toContain("native");
  expect(check("SELECT a.t0_tag FROM (SELECT NULL WHERE  FALSE) a").failures).toEqual([]);
});
test("a recursive inner CTE shadows its outer name", () => {
  const { check } = scenario("nested-folders");
  const result = check(
    "WITH RECURSIVE r AS (WITH RECURSIVE r AS (SELECT 1 UNION SELECT * FROM r) SELECT * FROM r) SELECT * FROM r",
  );
  expect(result.failures).toEqual([]);
  expect(result.vector.recursiveCteCount).toBe(1);
});
test("paired actions include dependencies reachable only through the second fragment", () => {
  const { bundle, request } = scenario();
  const op = request.operations[3];
  if (op.kind !== "sql.exists") throw Error("Expected exists");
  op.fragments = [{ action: "read" }, { action: "write" }];
  const rule = structuredClone(bundle.rules.allows[0]);
  rule.head.terms[1] = { kind: "const", value: { kind: "string", value: "write" } };
  rule.body = { kind: "atom", predicate: "extra", terms: [rule.head.terms[0]] };
  bundle.rules.allows.push(rule);
  bundle.declarations.tables.push({
    predicate: "extra",
    tableName: "extra_rows",
    columns: [{ column: "c0", termType: "User" }],
  });
  bundle.physicalTables.push({
    tableName: "extra_rows",
    columns: [{ name: "c0", sqlType: "uuid", nullable: false }],
    rows: [],
  });
  expect(
    analyzeSql(
      bundle,
      request,
      op,
      { sql: ["SELECT to_jsonb(c0) FROM role_rows"], paramCount: 0 },
      "pg",
    ).failures,
  ).toEqual([]);
});

test("filter result serialization preserves native checks on predicates", () => {
  const bundle = scenarios("pg").find((b) => b.seed === "item-role-lineage")!;
  const request = bundle.requests[0]!;
  const op = request.operations.find((o) => o.kind === "filter")!;
  const sql = `SELECT DISTINCT 'identity:Item'::text AS t0_tag, (i.id)::text COLLATE "C" AS t0_value FROM items i`;
  const check = (statement: string) =>
    analyzeSql(bundle, request, op, { sql: [statement], paramCount: 0 }, "pg");
  expect(check(sql).failures).toEqual([]);
  expect(check(sql + " WHERE i.id::text = 'a'").failures).toContain("native");
  expect(check("SELECT * FROM (" + sql + ") nested").failures).toContain("native");
});

test.each(["pg", "sqlite"] as const)(
  "quality gates measure %s SQL without changing default enforcement",
  (dialect) => {
    const { bundle, request } = scenario();
    const bind = dialect === "pg" ? "$1" : "?1";
    const fence = dialect === "pg" ? "OFFSET 0" : "LIMIT -1";
    const sql = `SELECT * FROM (SELECT c0 FROM role_rows WHERE c0 IS NOT NULL AND c0=${bind} ${fence}) x WHERE x.c0=${bind} AND EXISTS (SELECT 'é' AS unused FROM role_rows)`;
    const telemetry = { sql: [sql], paramCount: 1 };
    const { vector } = analyzeSql(bundle, request, request.operations[0], telemetry, dialect);
    expect(vector).toMatchObject({
      sqlBytes: Buffer.byteLength(sql),
      repeatedTableRefs: 2,
      leafFences: 1,
      wrapperSelects: 1,
      nonRecursiveLaterals: 0,
      redundantPredicates: 2,
      unprunedExistsAliases: 1,
    });
    const response = { ok: true as const, id: bundle.seed, requests: evaluateBundle(bundle) };
    Object.assign(response.requests[0].operations[0], { telemetry });
    const run = (qualityGates: boolean) => {
      const gates = new Gates("test", dialect, ["sdk"], {
        qualityGates,
        maxSqlBytes: 40,
        maxRepeatedTableRefs: 1,
        maxUnionBranches: 1,
      });
      gates.evaluate("sdk", bundle, response);
      return gates.finish();
    };
    expect(run(false).fatal).toBe(false);
    expect(run(true).issues.map((s) => s.split("/").at(-1)?.split(" ")[0])).toEqual(
      expect.arrayContaining([
        "leaf-fences",
        "wrapper-selects",
        "redundant-predicates",
        "exists-alias",
        "sql-bytes",
        "repeated-table-refs",
      ]),
    );
    telemetry.sql = ["SELECT 1 UNION ALL SELECT 2"];
    telemetry.paramCount = 0;
    expect(run(true).issues).toEqual([expect.stringContaining("max-union-branches")]);
    telemetry.sql = ["SELECT 1 FROM LATERAL (SELECT 1) x"];
    expect(run(true).issues).toEqual([expect.stringContaining("non-recursive-laterals")]);
    telemetry.sql = ["SELECT c0 FROM role_rows"];
    telemetry.paramCount = 0;
    expect(run(true).fatal).toBe(false);
  },
);

test("quality analysis scopes CTEs and exempts recursive steps and semi-joins", () => {
  const { check } = scenario();
  const { vector } =
    check(`WITH RECURSIVE r AS (SELECT c0 FROM role_rows UNION ALL SELECT c0 FROM r OFFSET 0)
  SELECT 1 FROM r JOIN r b ON true WHERE EXISTS (SELECT 1 FROM r OFFSET 0);
  SELECT 1 FROM LATERAL (SELECT 1) x WHERE c0 IS NOT NULL AND (c0=1 OR c1=2)`);
  expect(vector).toMatchObject({
    repeatedTableRefs: 1,
    leafFences: 0,
    nonRecursiveLaterals: 1,
    redundantPredicates: 0,
  });
});

test("only outer boolean queries count DISTINCT wrappers", () => {
  const { bundle, request, check } = scenario();
  const sql = "WITH q AS (SELECT DISTINCT 1 FROM (SELECT 1) a) SELECT DISTINCT 1 FROM (SELECT 1) b";
  expect(check(sql).vector.unprunedBooleanWrappers).toBe(1);
  expect(check("SELECT DISTINCT 1 FROM (SELECT 1) a LIMIT 1").vector.unprunedBooleanWrappers).toBe(
    0,
  );
  expect(
    check("SELECT EXISTS (SELECT DISTINCT 1 FROM (SELECT 1) a)").vector.unprunedBooleanWrappers,
  ).toBe(0);
  const query = request.operations.find((op) => op.kind === "query")!;
  const count = (op: typeof query) =>
    analyzeSql(bundle, request, op, { sql: [sql], paramCount: 0 }, "sqlite").vector
      .unprunedBooleanWrappers;
  expect(count(query)).toBe(0);
  expect(
    count({ ...query, args: query.args.map(() => ({ bound: { kind: "string", value: "a" } })) }),
  ).toBe(1);
});

test("only PostgreSQL escape literals without backslashes count", () => {
  const { bundle, request } = scenario();
  const sql = String.raw`SELECT E'abc', e'it''s', E'a\\b', $$E'x'$$, 'E''x''' -- E'ignore'`;
  const count = (dialect: "pg" | "sqlite", text: string) =>
    analyzeSql(bundle, request, request.operations[0], { sql: [text], paramCount: 0 }, dialect)
      .vector.unnecessaryEscapeStrings;
  expect(count("pg", sql)).toBe(2);
  expect(count("sqlite", "SELECT E'abc'")).toBe(0);
});

test("quality checks honor baseline entries and detect stale depth exceptions", () => {
  const { bundle } = scenario();
  const run = (sql: string, baseline: boolean, qualityGates = true) => {
    const gates = new Gates("test", "pg", ["sdk"], { qualityGates, maxSubqueryDepth: 1 });
    if (baseline)
      for (const key of ["boolean-wrappers", "escape-strings", "max-subquery-depth"])
        gates.entries.push({
          suite: "test",
          target: "sdk",
          seed_or_scenario: bundle.seed,
          check_id: "request/authorize/" + key,
        });
    const requests = evaluateBundle(bundle);
    Object.assign(requests[0].operations[0], { telemetry: { sql: [sql], paramCount: 0 } });
    gates.evaluate("sdk", bundle, { ok: true, id: bundle.seed, requests });
    return gates.finish();
  };
  const sql = "SELECT DISTINCT 1 FROM (SELECT E'x' FROM (SELECT 1) a) b";
  expect(run(sql, false, false).fatal).toBe(false);
  expect(run(sql, false).issues).toEqual(
    ["boolean-wrappers", "escape-strings", "max-subquery-depth"].map((k) =>
      expect.stringContaining(k),
    ),
  );
  expect(run(sql, true).fatal).toBe(false);
  expect(run("SELECT DISTINCT 1 FROM (SELECT E'x') b", true).issues[0]).toMatch(
    /stale.*max-subquery-depth|max-subquery-depth.*stale/,
  );
});

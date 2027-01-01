import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { loadBlood } from "../src/blood-release.js";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi, afterEach } from "vitest";
import { evaluateBundle } from "@useverdict/oracle";
import { campaignLevel2Bundle, Gates, scenarios } from "../src/index.js";
import { BloodOracle } from "../src/blood-oracle.js";
import { compareSql } from "../src/sql-oracle.js";

const shared =
  'WITH source AS NOT MATERIALIZED (SELECT t.id AS v0 FROM "public"."docs" t) SELECT s.v0 AS result FROM source s WHERE s.v0 = $1::text AND (s.v0 < $2 OR s.v0 > $2)';
test("alpha equivalence preserves bindings across reordered predicates", () => {
  const renamed =
    "WITH other AS NOT MATERIALIZED (SELECT a.id AS value FROM docs a) SELECT b.value AS allowed FROM other b WHERE ((b.value > $9 OR b.value < $9) AND b.value = $4::text)";
  expect(compareSql(shared, renamed, "pg")).toEqual({});
  expect(compareSql(shared, renamed.replace("> $9", "> $4"), "pg").normalizedCst).toBeTruthy();
  expect(compareSql("SELECT ?1, ?1", "SELECT ?3, ?3", "sqlite")).toEqual({});
  expect(compareSql("SELECT ?1, ?1", "SELECT ?, ?", "sqlite").normalizedCst).toBeTruthy();
});
const direct = "SELECT * FROM tbl";
const alias = "WITH s AS NOT MATERIALIZED (SELECT * FROM tbl) SELECT * FROM s";
const larger =
  "WITH s AS (SELECT * FROM tbl WHERE true) SELECT * FROM s UNION ALL SELECT * FROM tbl";
test("plan bounds allow fewer scans, CTEs and branches while strict comparison requires equality", () => {
  expect(compareSql(larger, direct, "pg", false, { compareCst: false })).toEqual({});
  expect(compareSql(larger, direct, "pg")).toMatchObject({
    planShape: expect.any(String),
    normalizedCst: expect.any(String),
  });
});
test.each(["pg", "sqlite"] as const)("bare aliases count each physical scan in %s", (dialect) => {
  for (const sql of [alias, alias.replace("NOT MATERIALIZED ", "")]) {
    expect(compareSql(direct, sql, dialect, false, { compareCst: false })).toEqual({});
    expect(compareSql(direct, sql, dialect).normalizedCst).toBeTruthy();
    expect(
      compareSql(direct, sql + " JOIN s b ON true", dialect, false, { compareCst: false })
        .planShape,
    ).toContain("scans");
  }
});
test.each([
  ["materialization", shared, shared.replace("NOT MATERIALIZED", "")],
  ["materialization", direct, alias.replace("NOT MATERIALIZED", "MATERIALIZED")],
  ["nonRecursiveCteCount", direct, alias.replace("FROM tbl", "FROM tbl WHERE true")],
  ["unionBranchCount", "SELECT 1", "SELECT 1 UNION SELECT 2"],
  ["laterals", direct, "SELECT * FROM LATERAL tbl"],
  ["offsetZero", direct, direct + " OFFSET 0"],
  ["scans", direct, direct + " JOIN tbl b ON true"],
  ["scans", direct, "SELECT * FROM unknown_table"],
  [
    "recursiveCteCount",
    "SELECT 1",
    "WITH RECURSIVE w AS (SELECT 1 UNION SELECT * FROM w) SELECT * FROM w",
  ],
] as const)("plan bounds reject excess %s in %s vs %s", (metric, blood, target) => {
  expect(compareSql(blood, target, "pg", false, { compareCst: false }).planShape).toContain(metric);
});

test.each([
  ["materialization", shared, shared.replace("NOT MATERIALIZED", "")],
  ["union", "SELECT 1", "SELECT 1 UNION ALL SELECT 2"],
  [
    "lateral fence",
    "SELECT 1 FROM a JOIN b ON a.id=b.id",
    "SELECT 1 FROM a CROSS JOIN LATERAL (SELECT * FROM b WHERE a.id=b.id OFFSET 0) b",
  ],
  [
    "extra recursion",
    "SELECT 1",
    "WITH RECURSIVE walk AS (SELECT 1 UNION SELECT * FROM walk) SELECT * FROM walk",
  ],
  ["physical table", "SELECT id FROM a", "SELECT id FROM b"],
  ["repeat scan", "SELECT id FROM a", "SELECT id FROM a JOIN a b ON true"],
] as const)("%s changes plan shape", (_, blood, target) => {
  expect(compareSql(blood, target, "pg").planShape).toContain("Blood");
});
test.each([
  ["double cast", "SELECT $1::text", "SELECT $1::text::text"],
  ["unsplit inequality", "SELECT x FROM t WHERE x < $1 OR x > $1", "SELECT x FROM t WHERE x != $1"],
  ["physical column", "SELECT a.x FROM t a", "SELECT a.y FROM t a"],
  [
    "shadowed alias",
    "SELECT a.x FROM t a WHERE EXISTS (SELECT 1 FROM t b WHERE b.x=a.x)",
    "SELECT a.x FROM t a WHERE EXISTS (SELECT 1 FROM t b WHERE b.x=b.x)",
  ],
  ["precedence", "SELECT 1 WHERE a AND (b OR c)", "SELECT 1 WHERE a AND b OR c"],
] as const)("%s changes normalized CST", (_, blood, target) => {
  expect(compareSql(blood, target, "pg").normalizedCst).toContain("Blood");
});

test.each(["pg", "sqlite"] as const)(
  "Blood v0.0.7 matches its own SQL across %s scenarios and level2",
  (dialect) => {
    const oracle = new BloodOracle(dialect);
    const gates = new Gates("level2-" + dialect, dialect, ["blood"], { sqlOracle: "blood-strict" });
    const kinds = new Set<string>();
    let count = 0;
    for (const bundle of [
      ...scenarios(dialect),
      ...Array.from({ length: 200 }, (_, i) =>
        campaignLevel2Bundle("level2-" + i, dialect, true, true),
      ),
    ]) {
      const requests = evaluateBundle(bundle);
      const compile = oracle.forBundle(bundle);
      for (const [r, request] of bundle.requests.entries()) {
        for (const [o, op] of request.operations.entries()) {
          if (op.kind === "filter" || op.kind === "prove") continue;
          const plan = compile(request, op);
          if (!plan.sql) continue;
          kinds.add(op.kind);
          count++;
          Object.assign(requests[r].operations[o], {
            telemetry: { sql: [plan.sql], paramCount: plan.params.length },
          });
        }
      }
      gates.evaluate("blood", bundle, { id: bundle.seed, ok: true, requests });
    }
    oracle.close();
    expect(kinds).toEqual(
      new Set(["authorize", "enumerate", "query", "sql.exists", "sql.enumerate"]),
    );
    expect(count).toBe(dialect === "pg" ? 6937 : 6931);
    expect(gates.finish().issues.filter((issue) => issue.includes("sql-oracle/"))).toEqual([]);
  },
  120000,
);
test("inline host VALUES wraps only the policy predicate", () => {
  const predicate = "EXISTS (SELECT 1 FROM docs d WHERE d.id=c.id AND d.owner=$1::text)";
  const host =
    "SELECT c.id FROM (VALUES ($1::text),($2::text)) AS c(id) WHERE " +
    predicate.replace("$1", "$3");
  expect(compareSql(predicate, host, "pg", true)).toEqual({});
  expect(compareSql(predicate, host.replace("docs", "others"), "pg", true).planShape).toContain(
    "scans",
  );
});

test("scope and column positions survive recursive renaming", () => {
  const query =
    "WITH RECURSIVE path(x) AS (SELECT id FROM docs UNION SELECT p.x FROM path p) SELECT x AS result FROM path";
  const target =
    "WITH RECURSIVE walk(y) AS (SELECT id FROM docs UNION SELECT w.y FROM walk w) SELECT y AS allowed FROM walk";
  expect(compareSql(query, target, "pg")).toEqual({});
  expect(compareSql(query, target.replace("UNION", "UNION ALL"), "pg").normalizedCst).toContain(
    "ALL",
  );
});

test("gate IDs track failures and stale entries independently of quality gates", () => {
  const bundle = scenarios("pg").find((b) => b.seed === "sql-composition")!;
  const input = bundle.requests[0];
  const op = input.operations.find((o) => o.kind === "authorize")!;
  const requests = evaluateBundle(bundle);
  const output = requests[0].operations.find((o) => o.id === op.id)!;
  const oracle = new BloodOracle("pg");
  const plan = oracle.forBundle(bundle)(input, op);
  oracle.close();
  const telemetry = { sql: [plan.sql! + " UNION ALL SELECT 1"], paramCount: plan.params.length };
  Object.assign(output, { telemetry });
  const run = (baseline?: string, sqlOracle: "blood" | "blood-strict" = "blood-strict") => {
    const gates = new Gates("scenarios-pg", "pg", ["test"], { sqlOracle, baseline });
    gates.evaluate("test", bundle, { id: bundle.seed, ok: true, requests });
    return gates.finish().issues.filter((issue) => issue.includes("sql-oracle/"));
  };
  const prefix = input.id + "/" + op.id + "/sql-oracle/";
  const ids = [prefix + "plan-shape", prefix + "normalized-cst"];
  expect(run(undefined, "blood").map((issue) => issue.split(" ")[2])).toEqual([ids[0]]);
  expect(run().map((issue) => issue.split(" ")[2])).toEqual(ids);
  const dir = mkdtempSync(join(tmpdir(), "blood-baseline-"));
  try {
    const file = join(dir, "baseline.json");
    writeFileSync(
      file,
      JSON.stringify(
        ids.map((check_id) => ({
          target: "test",
          seed_or_scenario: bundle.seed,
          suite: "scenarios-pg",
          check_id,
        })),
      ),
    );
    expect(run(file)).toEqual([]);
    expect(run(file, "blood")).toEqual([]);
    telemetry.sql = [plan.sql!];
    expect(run(file, "blood")).toEqual(["test " + bundle.seed + " " + ids[0] + " stale baseline"]);
    expect(run(file)).toEqual(
      ids.map((id) => "test " + bundle.seed + " " + id + " stale baseline"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

afterEach(() => vi.unstubAllEnvs());

test("explicit compiler overrides precede cache and download", () => {
  const dir = mkdtempSync(join(tmpdir(), "blood-override-"));
  try {
    const local = join(dir, "local");
    const explicit = join(dir, "explicit");
    writeFileSync(local, "local");
    writeFileSync(explicit, "explicit");
    vi.stubEnv("VERDICT_BLOOD_WASM", local);
    expect(loadBlood().toString()).toBe("local");
    expect(loadBlood(explicit).toString()).toBe("explicit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release verification rejects corrupt bytes and repairs the cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "blood-cache-"));
  vi.stubEnv("VERDICT_BLOOD_WASM", undefined);
  vi.stubEnv("VERDICT_CONFORMANCE_CACHE_DIR", dir);
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const entry = Buffer.alloc(1024);
  entry.write("folder/verdict.wasm");
  entry.write("00000000004", 124);
  entry.write("0", 156);
  entry.write("wasm", 512);
  const archive = gzipSync(entry);
  const release = {
    version: "test",
    archiveUrl: "unused",
    archiveSha256: digest(archive),
    wasmEntry: "folder/verdict.wasm",
    wasmSha256: digest(Buffer.from("wasm")),
  };
  const download = vi.fn(() => archive);
  const cache = join(dir, "blood/test/verdict.wasm");
  try {
    expect(() => loadBlood(undefined, { ...release, archiveSha256: "bad" }, download)).toThrow(
      /archive SHA-256/,
    );
    expect(() => loadBlood(undefined, { ...release, wasmSha256: "bad" }, download)).toThrow(
      /Wasm SHA-256/,
    );
    expect(() => readFileSync(cache)).toThrow(/ENOENT/);
    download.mockClear();
    expect(loadBlood(undefined, release, download).toString()).toBe("wasm");
    expect(loadBlood(undefined, release, download).toString()).toBe("wasm");
    expect(download).toHaveBeenCalledTimes(1);
    const manifest = join(dir, "release.json");
    writeFileSync(manifest, JSON.stringify(release));
    vi.stubEnv("VERDICT_BLOOD_RELEASE", manifest);
    expect(loadBlood(undefined, undefined, download).toString()).toBe("wasm");
    vi.stubEnv("VERDICT_BLOOD_WASM", "missing.wasm");
    expect(() => loadBlood()).toThrow(/VERDICT_BLOOD_RELEASE/);
    expect(loadBlood(cache).toString()).toBe("wasm");
    vi.stubEnv("VERDICT_BLOOD_RELEASE", "missing.json");
    expect(loadBlood(undefined, undefined, download, manifest).toString()).toBe("wasm");
    expect(download).toHaveBeenCalledTimes(1);
    for (const invalid of [
      { version: ".." },
      { version: "../bad" },
      { version: "." },
      { version: "a/b" },
      { archiveUrl: " " },
      { wasmEntry: null },
      { archiveSha256: "a".repeat(63) },
      { wasmSha256: "z".repeat(64) },
    ]) {
      writeFileSync(manifest, JSON.stringify({ ...release, ...invalid }));
      expect(() => loadBlood(undefined, undefined, download, manifest)).toThrow(
        Object.keys(invalid)[0],
      );
    }
    writeFileSync(manifest, "{");
    expect(() => loadBlood(undefined, undefined, download, manifest)).toThrow(SyntaxError);
    vi.stubEnv("VERDICT_BLOOD_WASM", undefined);
    vi.stubEnv("VERDICT_BLOOD_RELEASE", undefined);
    writeFileSync(cache, "broken");
    expect(loadBlood(undefined, release, download).toString()).toBe("wasm");
    expect(download).toHaveBeenCalledTimes(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite resolves main but preserves attached databases", () => {
  const sql = "SELECT id FROM tasks";
  expect(compareSql(sql, "SELECT id FROM main.tasks", "sqlite")).toEqual({});
  expect(compareSql(sql, "SELECT id FROM aux.tasks", "sqlite").planShape).toBeTruthy();
});

test.each([
  ["NOT (x IS NULL)", "x IS NOT NULL"],
  ["NOT x IS NULL", "x IS NOT NULL"],
  ["x <> y", "x != y"],
  ["CAST(x AS TIMESTAMP WITH TIME ZONE)", "x::timestamptz"],
  ["x::BIGINT", "x::bigint"],
  ["CAST(x AS TEXT)", "x::text"],
])("equivalent expressions %s and %s", (a, b) => {
  expect(compareSql("SELECT " + a, "SELECT " + b, "pg")).toEqual({});
});

test.each([
  ["SELECT DISTINCT c.id FROM vconf_cand_exists c", "c.id"],
  ["SELECT v.key FROM unnest($1::text[]) v(key)", "v.key"],
  ["SELECT c.column1 FROM (VALUES ($1)) AS c(column1)", "c.column1"],
])("extracts semi-join from %s", (host, outer) => {
  const predicate = "c.id IN (SELECT id FROM tasks)";
  expect(
    compareSql(predicate, host + " WHERE " + predicate.replace("c.id", outer), "pg", true),
  ).toEqual({});
});

test("paired decisions retain the correlated actor and resource", () => {
  const predicate = "EXISTS (SELECT 1 FROM tasks t WHERE t.owner=c.actor AND t.id=c.resource)";
  const host =
    "WITH pairs(pair_index,actor,resource) AS (VALUES (1,$1,$2)) SELECT a.pair_index, (" +
    predicate.replace("c.actor", "a.actor").replace("c.resource", "r.resource") +
    ") AS decision_0 FROM pairs a JOIN pairs r USING (pair_index)";
  expect(compareSql(predicate, host, "pg", true)).toEqual({});
  expect(
    compareSql(predicate, host.replace("r.resource", "r.actor"), "pg", true).normalizedCst,
  ).toBeTruthy();
});

test("sandbox schemas resolve only declared physical tables", () => {
  const sql = "SELECT id FROM tasks";
  const host = { tables: ["tasks"] };
  for (const schema of ["fuzz_ts_123_abc", "vconf_seed_42"]) {
    expect(compareSql(sql, "SELECT id FROM " + schema + ".tasks", "pg", false, host)).toEqual({});
    expect(compareSql(sql, "SELECT id FROM " + schema + ".tasks", "pg").planShape).toBeTruthy();
  }
  expect(compareSql(sql, "SELECT id FROM tenant.tasks", "pg", false, host).planShape).toBeTruthy();
});

test("enumeration extracts only the permitted relation", () => {
  const sql = "SELECT id FROM tasks";
  const joined =
    "SELECT DISTINCT c.id FROM vconf_cand_enum c JOIN (" + sql + ") permitted ON permitted.id=c.id";
  const membership =
    'SELECT c.column1 FROM (VALUES ($1)) AS c(column1) WHERE c.column1 COLLATE "C" IN (' +
    sql +
    ")";
  for (const host of [joined, membership]) {
    expect(compareSql(sql, host, "pg", false, { enumerate: true })).toEqual({});
    expect(
      compareSql(sql, host.replace("tasks", "tasks JOIN tasks t ON true"), "pg", false, {
        enumerate: true,
      }).planShape,
    ).toContain("scans");
  }
});

test("paired projections keep each decision and its binding", () => {
  const first = "EXISTS (SELECT 1 FROM tasks WHERE owner=c.actor_id)";
  const second = "EXISTS (SELECT 1 FROM tasks WHERE id=c.resource_id)";
  const sql = "(" + first + ") AS allowed0, (" + second + ") AS allowed1";
  const host =
    "CREATE TEMP TABLE vconf_pairs (seq int); SELECT c.seq, (" +
    first +
    "), (" +
    second +
    ") FROM vconf_pairs c";
  const options = { actorColumn: "actor_id", resourceColumn: "resource_id" };
  expect(compareSql(sql, host, "pg", true, options)).toEqual({});
  expect(
    compareSql(sql, host.replace("c.resource_id", "c.actor_id"), "pg", true, options).normalizedCst,
  ).toBeTruthy();
  const rust =
    "SELECT c.column1, c.column2, " +
    first.replace("actor_id", "column1") +
    ", " +
    second.replace("resource_id", "column2") +
    " FROM (VALUES (?1,?2)) c";
  expect(compareSql(sql, rust, "sqlite", true, options)).toEqual({});
});

test("candidate wrappers preserve inner fences and extra statements", () => {
  const sql = "EXISTS (SELECT 1 FROM tasks WHERE id=c.id)";
  const host = "SELECT c.id FROM temp._verdict_candidates c WHERE " + sql;
  expect(compareSql(sql, host, "sqlite", true)).toEqual({});
  expect(
    compareSql(sql, host + "; " + host.replace("tasks", "other"), "sqlite", true).planShape,
  ).toContain("scans");
  const fenced = host.replace("tasks", "tasks CROSS JOIN LATERAL (SELECT 1 OFFSET 0) f");
  expect(compareSql(sql, fenced, "pg", true).planShape).toContain("offsetZero");
  expect(
    compareSql(sql, host.replace("tasks", "tasks JOIN tasks t ON true"), "sqlite", true).planShape,
  ).toContain("scans");
});

test("candidate projection and lateral host preserve the inner predicate", () => {
  const sql = "c.id IN (SELECT id FROM tasks)";
  const host =
    "SELECT v.key, (" +
    sql.replace("c.id", "v.key") +
    ") AS decision FROM unnest($1::text[]) v(key)";
  expect(compareSql(sql, host, "pg", true)).toEqual({});
  const lateral =
    "SELECT v.key, d.decision FROM unnest($1::text[]) v(key) CROSS JOIN LATERAL (SELECT " +
    sql.replace("c.id", "v.key") +
    " AS decision) d";
  expect(compareSql(sql, lateral, "pg", true)).toEqual({});
  expect(
    compareSql(sql, lateral.replace(" AS decision", " AS decision OFFSET 0"), "pg", true).planShape,
  ).toContain("offsetZero");
});

test("mixed candidate groups retain every nonconstant predicate", () => {
  const sql = "c.id IN (SELECT id FROM tasks)";
  const host = "SELECT c.id FROM vconf_cand_exists c WHERE ";
  const mixed = host + sql + "; " + host + "FALSE";
  expect(compareSql(sql, mixed, "pg", true, { candidateTypes: 2 })).toEqual({});
  expect(compareSql(sql, mixed, "pg", true).normalizedCst).toBeTruthy();
  expect(
    compareSql(sql, mixed.replace("FALSE", sql.replace("tasks", "other")), "pg", true, {
      candidateTypes: 2,
    }).planShape,
  ).toContain("scans");
});

test("Blood chooses the requested correlation mode and paired columns", () => {
  const bundle = scenarios("pg").find((b) => b.seed === "separation-of-duties")!;
  const req = bundle.requests[0];
  const op = req.operations.find((o) => o.kind === "sql.exists")!;
  if (op.kind !== "sql.exists") throw new Error("Missing exists operation");
  const oracle = new BloodOracle("pg");
  const compile = oracle.forBundle(bundle);
  const correlated = compile(req, { ...op, correlated: true }).sql!;
  const semi = compile(req, { ...op, correlated: false }).sql!;
  expect(correlated).toContain("EXISTS");
  expect(semi).toContain(" IN (");
  expect(semi).toContain("c.id");
  const paired = compile(req, {
    ...op,
    mode: "semi-join",
    correlated: false,
    pairs: [[op.actor, op.candidateDomain[0]]],
    actorColumn: "person",
    resourceColumn: "item",
  }).sql!;
  expect(paired).toContain('c."person"');
  expect(paired).toContain('c."item"');
  expect(paired).toContain(" IN (");
  oracle.close();
});

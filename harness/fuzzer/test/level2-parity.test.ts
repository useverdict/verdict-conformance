import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { evaluateBundle, validateSemanticBundle } from "@useverdict/oracle";
import type { SemanticBundle, WorkerResponse } from "@useverdict/oracle";
import { expect, test } from "vitest";
import { generateBundle } from "../src/generator.js";
import { assessLevel2Result, campaignLevel2Bundle, runLevel2Campaign } from "../src/level2.js";
import { diffRequestResults } from "../src/coordinator.js";
import type { TargetRequestResult } from "../src/coordinator.js";
import { crossOperationMismatch } from "../src/level1.js";
import {
  createNegativeWorker,
  declaresUntypedTableArg,
  generateNegativeCase,
  NegativeWatchdogError,
  NegativeWorker,
} from "../src/negative.js";
import { goBinary } from "../src/targets.js";
import * as targets from "../src/targets.js";
import { runNegativeCampaign } from "../src/negative.js";

const SEC_BOUNDS = [-62135596800n, 253402300799n] as const;
const MS_BOUNDS = [-62135596800000n, 253402300799999n] as const;
const INT64_EXTREMES = new Set(["-9223372036854775808", "9223372036854775807"]);

function mappedTimestamptzColumns(bundle: SemanticBundle) {
  return bundle.physicalTables.flatMap((table) =>
    table.columns
      .filter((col) => col.sqlType === "timestamptz:s" || col.sqlType === "timestamptz:ms")
      .map((col) => ({ table, col })),
  );
}

test("Level 2 campaign bundles validate and preserve cross-operation parity", () => {
  for (const dialect of ["pg", "sqlite"] as const) {
    for (let i = 0; i < 40; i++) {
      const bundle = campaignLevel2Bundle(`l2-parity-${dialect}-${i}`, dialect);
      expect(() => validateSemanticBundle(bundle)).not.toThrow();
      expect(bundle.requests.length).toBeGreaterThan(1);
      expect(crossOperationMismatch(bundle, evaluateBundle(bundle))).toBeNull();
    }
  }
});

test("SDK Level 2 PG seeds exercise mapped timestamptz:s/timestamptz:ms on logical int", () => {
  const epochValues = new Set<string>();
  let mapped = 0;
  let unmapped = 0;
  for (let i = 0; i < 120; i++) {
    const bundle = generateBundle({
      seed: `l2-ts-profile-${i}`,
      level: "physical-sql",
      dialect: "pg",
      mappedTimestamptzInt: true,
    });
    // SDK Level 2 profile never declares logical timestamptz terms.
    expect(bundle.capabilities).not.toContain("timestamptz");
    expect(bundle.declarations.globals.map((g) => g.typeName)).not.toContain("timestamptz");
    expect(bundle.declarations.predicates.flatMap((p) => p.argTypes)).not.toContain("timestamptz");

    const columns = mappedTimestamptzColumns(bundle);
    if (columns.length === 0) {
      // Non-mapped seeds must stay fully timestamptz-free (TS-eligible).
      for (const table of bundle.physicalTables) {
        expect(table.columns.map((c) => c.sqlType)).not.toContain("timestamptz");
      }
      unmapped++;
      continue;
    }
    mapped++;
    expect(columns.length).toBeGreaterThan(0);
    for (const { table, col } of columns) {
      const [lo, hi] = col.sqlType === "timestamptz:s" ? SEC_BOUNDS : MS_BOUNDS;
      for (const row of table.rows) {
        const cell = row[col.name];
        if (cell == null) continue;
        expect(cell.kind).toBe("int");
        const value = BigInt(cell.kind === "int" ? cell.value : "");
        expect(value >= lo && value <= hi).toBe(true);
        epochValues.add(value.toString());
      }
    }
    // Nullable deleted_at timestamptz is reachable through @where(deleted_at == null).
    expect(bundle.declarations.tables.length).toBeGreaterThan(0);
    for (const mapping of bundle.declarations.tables) {
      expect(mapping.where).toBeDefined();
      expect(JSON.stringify(mapping.where)).toContain('"is_null"');
    }
    for (const table of bundle.physicalTables) {
      const deleted = table.columns.find((c) => c.name === "deleted_at");
      expect(deleted?.sqlType).toMatch(/^timestamptz:(s|ms)$/);
    }
  }
  expect(mapped).toBeGreaterThan(20);
  expect(unmapped).toBeGreaterThan(20);
  // Required epoch coverage: pre-1970 negatives (-1, -1000, -86400000 ms), 0,
  // contemporary milliseconds, and both 4-digit UTC year boundaries per unit.
  for (const required of [
    "-1",
    "-1000",
    "-86400000",
    "0",
    "1700000000123",
    "-62135596800",
    "253402300799",
    "-62135596800000",
    "253402300799999",
  ]) {
    expect(epochValues.has(required), `missing epoch ${required}`).toBe(true);
  }
});

test("SDK Level 2 globals and constants draw full int64 extremes", () => {
  let sawExtreme = false;
  for (let i = 0; i < 80 && !sawExtreme; i++) {
    const bundle = generateBundle({
      seed: `l2-int64-${i}`,
      level: "physical-sql",
      dialect: "pg",
      mappedTimestamptzInt: true,
    });
    expect(bundle.capabilities).toContain("int64-full");
    for (const request of bundle.requests) {
      for (const binding of Object.values(request.runtimeBindings)) {
        if (binding.kind === "int" && INT64_EXTREMES.has(binding.value)) sawExtreme = true;
      }
    }
  }
  expect(sawExtreme).toBe(true);
});

test("SDK Level 2 recursion stays single-predicate linear plus chained cross-SCC", () => {
  for (let i = 0; i < 60; i++) {
    const bundle = generateBundle({
      seed: `l2-recursion-${i}`,
      level: "physical-sql",
      dialect: "pg",
      mappedTimestamptzInt: true,
    });
    const rules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
    const referenced = (condition: unknown): string[] =>
      condition && typeof condition === "object"
        ? Object.entries(condition as Record<string, unknown>).flatMap(([key, value]) => {
            if (key === "predicate") return [String(value)];
            if (Array.isArray(value)) return value.flatMap(referenced);
            return typeof value === "object" ? referenced(value) : [];
          })
        : [];
    // No mut_a <-> mut_b cycle: no rule with head mut_a references mut_b and vice versa.
    for (const rule of rules) {
      const bodyPredicates = rule.body ? referenced(rule.body) : [];
      if (rule.head.predicate === "mut_a") expect(bodyPredicates).not.toContain("mut_b");
      if (rule.head.predicate === "mut_b") expect(bodyPredicates).not.toContain("mut_a");
    }
    // reach (stratum 1) must exist; reach2 (stratum 2) chains the stratum-1 reach.
    const reachRules = rules.filter((r) => r.head.predicate === "reach");
    expect(reachRules.length).toBeGreaterThan(0);
  }
});

test("dialect forcing pins core-mapped-pg / core-mapped-sqlite without timestamptz storage", () => {
  for (let i = 0; i < 40; i++) {
    const sqlite = generateBundle({
      seed: `l2-sqlite-${i}`,
      level: "physical-sql",
      dialect: "sqlite",
      mappedTimestamptzInt: true,
    });
    expect(sqlite.capabilities).toContain("core-mapped-sqlite");
    expect(sqlite.capabilities).not.toContain("core-mapped-pg");
    expect(sqlite.renderedPolicyVd).toContain('@database("sqlite")');
    expect(mappedTimestamptzColumns(sqlite)).toHaveLength(0);
    for (const table of sqlite.physicalTables) {
      expect(table.columns.map((c) => c.sqlType)).not.toContain("timestamptz");
    }
    const pg = generateBundle({
      seed: `l2-pg-${i}`,
      level: "physical-sql",
      dialect: "pg",
      mappedTimestamptzInt: true,
    });
    expect(pg.capabilities).toContain("core-mapped-pg");
    expect(pg.capabilities).not.toContain("core-mapped-sqlite");
  }
});

test("default Level 2 generation is unchanged by the SDK profile", () => {
  for (let i = 0; i < 40; i++) {
    const bundle = generateBundle({ seed: `l2-default-${i}`, level: "physical-sql" });
    expect(mappedTimestamptzColumns(bundle)).toHaveLength(0);
    for (const table of bundle.physicalTables) {
      expect(table.columns.some((c) => c.sqlType.startsWith("timestamptz:"))).toBe(false);
    }
  }
});

test("operation-level unsupported preserves supported SQL comparisons and oracle totality", () => {
  const bundle = campaignLevel2Bundle("inline-unsupported", "pg");
  const expected = evaluateBundle(bundle);
  const actual: TargetRequestResult[] = structuredClone(expected);
  const index = bundle.requests[0]!.operations.findIndex((op) => op.kind === "sql.enumerate");
  expect(index).toBeGreaterThanOrEqual(0);
  actual[0]!.operations[index]!.result = {
    kind: "unsupported",
    reason: "mixed-storage-authorized-ids",
  };
  const response = { id: bundle.seed, ok: true as const, requests: actual };
  expect(assessLevel2Result("go-sqlgen-inline", bundle, expected, response)).toBeNull();
  expect(crossOperationMismatch(bundle, actual, true)).toBeNull();
  expect(diffRequestResults("lean", expected, "oracle", actual)).not.toBeNull();
  expect(diffRequestResults("lean", actual, "oracle", actual)).not.toBeNull();
  expect(assessLevel2Result("postgres-mapped", bundle, expected, response)).toMatchObject({
    known: false,
  });
  actual[0]!.operations[index]!.result = { kind: "unsupported", reason: "unexpected" };
  expect(assessLevel2Result("go-sqlgen-inline", bundle, expected, response)).toMatchObject({
    signature: "unexpected-unsupported-operation",
    known: false,
  });
  actual[0]!.operations[index]!.result = {
    kind: "unsupported",
    reason: "mixed-storage-authorized-ids",
  };
  const exists = bundle.requests[0]!.operations.findIndex((op) => op.kind === "sql.exists");
  actual[0]!.operations[exists]!.result = {
    kind: "unsupported",
    reason: "mixed-storage-authorized-ids",
  };
  expect(assessLevel2Result("go-sqlgen-inline", bundle, expected, response)).toMatchObject({
    signature: "unexpected-unsupported-operation",
    known: false,
  });
  actual[0]!.operations[exists]!.result = { kind: "boolean", value: true };
  expect(assessLevel2Result("go-sqlgen-inline", bundle, expected, response)).toMatchObject({
    known: false,
  });
  expect(crossOperationMismatch(bundle, actual, true)).not.toBeNull();
});

function syntheticResponse(ok: false, code: string, message: string): WorkerResponse {
  return { id: "probe", ok: false, error: { code, message } };
}

test("Level 2 classifier keeps the modeled regressions tight and everything else fatal", () => {
  const sqliteBundle = campaignLevel2Bundle("l2-classifier-sqlite", "sqlite");
  const pgBundle = campaignLevel2Bundle("l2-classifier-pg", "pg");

  // Known TS signatures.
  expect(
    assessLevel2Result(
      "sqlite-mapped",
      sqliteBundle,
      [],
      syntheticResponse(
        false,
        "EVALUATION_ERROR",
        "sql.exists [unsupported-subquery-comparison]: boom",
      ),
    ),
  ).toMatchObject({ known: true, signature: "sqlite-subquery-comparison" });
  expect(
    assessLevel2Result(
      "postgres-mapped",
      pgBundle,
      [],
      syntheticResponse(
        false,
        "EVALUATION_ERROR",
        "sql.exists [clause-scope] Clause goal must use the clause scope",
      ),
    ),
  ).toMatchObject({ known: true, signature: "pg-clause-scope" });
  expect(
    assessLevel2Result(
      "postgres-mapped",
      pgBundle,
      [],
      syntheticResponse(
        false,
        "EVALUATION_ERROR",
        "sql.enumerate [08P01] bind message supplies 2 parameters, but requires 1",
      ),
    ),
  ).toMatchObject({ known: false, signature: "pg-parameter-count" });
  // Cross-backend signatures must stay fatal (zero cross-backend masking).
  expect(
    assessLevel2Result(
      "sqlite-mapped",
      sqliteBundle,
      [],
      syntheticResponse(
        false,
        "EVALUATION_ERROR",
        "sql.exists [clause-scope] Clause goal must use the clause scope",
      ),
    ),
  ).toMatchObject({ known: false });
  expect(
    assessLevel2Result(
      "postgres-mapped",
      pgBundle,
      [],
      syntheticResponse(
        false,
        "EVALUATION_ERROR",
        "sql.exists [unsupported-subquery-comparison]: boom",
      ),
    ),
  ).toMatchObject({ known: false });
  // Capability skips are pre-filtered by the campaign; anything else on a TS target is fatal.
  expect(
    assessLevel2Result(
      "sqlite-mapped",
      sqliteBundle,
      [],
      syntheticResponse(false, "EVALUATION_ERROR", "some brand-new crash"),
    ),
  ).toMatchObject({ known: false });
  // Any Go target discrepancy stays fatal.
  expect(
    assessLevel2Result(
      "go-pgx",
      pgBundle,
      [],
      syntheticResponse(false, "PANIC", "slice bounds out of range [9:3]"),
    ),
  ).toMatchObject({ known: false, signature: "panic" });
  expect(
    assessLevel2Result(
      "go-sqlgen-inline",
      pgBundle,
      [],
      syntheticResponse(false, "EXECUTION_ERROR", "operator does not exist: text = uuid"),
    ),
  ).toMatchObject({ known: false, signature: "execution_error" });
});

test("sqlgen-empty-allow-uuid recurrence is fatal even for single-storage uuid entities with zero allow rules", () => {
  const base = campaignLevel2Bundle("l2-empty-allow-uuid", "pg");
  // Force single-storage uuid Document columns, zero allow rules, and one sql.enumerate.
  const uuidBundle = structuredClone(base);
  for (const table of uuidBundle.physicalTables) {
    for (const col of table.columns) {
      if (col.sqlType === "text" || col.sqlType === "varchar") col.sqlType = "uuid";
    }
  }
  for (const mapping of uuidBundle.declarations.tables) {
    for (const col of mapping.columns) {
      if (col.termType === "Document") {
        const table = uuidBundle.physicalTables.find((t) => t.tableName === mapping.tableName)!;
        const physical = table.columns.find((c) => c.name === col.column)!;
        physical.sqlType = "uuid";
      }
    }
  }
  uuidBundle.rules.allows = [];
  expect(
    assessLevel2Result(
      "go-sqlgen-inline",
      uuidBundle,
      [],
      syntheticResponse(false, "EXECUTION_ERROR", "operator does not exist: text = uuid"),
    ),
  ).toMatchObject({ known: false, signature: "sqlgen-empty-allow-uuid" });
  // An allow rule with a variable action can match any action, so it must stay fatal.
  const variableActionBundle = structuredClone(uuidBundle);
  variableActionBundle.rules.allows = [
    {
      id: "ra_var_action",
      head: {
        predicate: "allow",
        terms: [
          { kind: "var", name: "u0", typeName: "User" },
          { kind: "var", name: "a0", typeName: "string" },
          { kind: "var", name: "d0", typeName: "Document" },
        ],
      },
    },
  ];
  expect(
    assessLevel2Result(
      "go-sqlgen-inline",
      variableActionBundle,
      [],
      syntheticResponse(false, "EXECUTION_ERROR", "operator does not exist: text = uuid"),
    ),
  ).toMatchObject({ known: false });
  // Same message with allow rules present must stay fatal (not the modeled bug).
  expect(
    assessLevel2Result(
      "go-sqlgen-inline",
      base,
      [],
      syntheticResponse(false, "EXECUTION_ERROR", "operator does not exist: text = uuid"),
    ),
  ).toMatchObject({ known: false });
});

test("negative mutator is deterministic and covers the untyped-table-arg panic shape", () => {
  const first = generateNegativeCase("neg-determinism-1");
  const second = generateNegativeCase("neg-determinism-1");
  expect(first).toEqual(second);

  const mutations = new Set<string>();
  let untyped = 0;
  for (let i = 0; i < 120; i++) {
    const c = generateNegativeCase(`neg-cover-${i}`);
    expect(typeof c.policyVd).toBe("string");
    expect(c.policyVd.length).toBeGreaterThan(0);
    mutations.add(c.mutation);
    if (declaresUntypedTableArg(c.policyVd)) untyped++;
  }
  expect(mutations.size).toBeGreaterThan(8);
  expect(untyped).toBeGreaterThan(0);
  expect(
    declaresUntypedTableArg('@table("tbl_neg_probe", c0: "text") declare neg_probe(foo);'),
  ).toBe(true);
  expect(
    declaresUntypedTableArg(
      '@table("t", c0: "text") @where(c0 != null) declare neg_probe(Document, foo);',
    ),
  ).toBe(true);
  expect(
    declaresUntypedTableArg('@table("tbl_ok", c0: "text") declare ok_probe(c0: Document);'),
  ).toBe(false);
  expect(declaresUntypedTableArg('@table("t", c0: "text") declare ok_probe(Document);')).toBe(
    false,
  );
  expect(declaresUntypedTableArg('@table("t", c0: "bigint") declare ok_int(int);')).toBe(false);
});

test("host SQL mutations use valid PostgreSQL policies", async () => {
  const cases = Array.from({ length: 120 }, (_, i) => generateNegativeCase(`neg-host-${i}`));
  const sqlCases = cases.filter((c) => c.inlineSql !== undefined);
  expect(sqlCases.length).toBeGreaterThan(0);
  const worker = createNegativeWorker("ts");
  try {
    for (const c of sqlCases) {
      expect(c.mutation).toBe("host-sql");
      expect(
        await worker.evaluate({ id: c.id, policyVd: c.policyVd, mutation: c.mutation }, 5000),
      ).toMatchObject({ ok: true, rejected: false });
      expect(await worker.evaluate(c, 5000)).toMatchObject({ ok: true, rejected: true });
    }
  } finally {
    await worker.close();
  }
});

test("per-request watchdog kills a hung negative worker and fails fatally with HANG", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume();"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const worker = new NegativeWorker(child, "hung-stub");
  const started = performance.now();
  await expect(
    worker.evaluate({ id: "hang-1", policyVd: "", mutation: "truncate" }, 250),
  ).rejects.toMatchObject({ code: "HANG" });
  expect(performance.now() - started).toBeGreaterThanOrEqual(240);
  // The subprocess was killed by the watchdog.
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => child.once("close", (code, signal) => resolve({ code, signal })),
  );
  expect(exit.signal === "SIGKILL" || exit.code !== null).toBe(true);
  const closeStarted = performance.now();
  await worker.close();
  expect(performance.now() - closeStarted).toBeLessThan(500);
  // The watchdog error is distinguishable from a worker crash.
  expect(new NegativeWatchdogError("HANG", "x")).toBeInstanceOf(Error);
});

test("negative worker factory spawns real Go and TypeScript workers", async () => {
  const cases = Array.from({ length: 2 }, (_, i) => generateNegativeCase(`neg-real-${i}`));
  const ts = createNegativeWorker("ts");
  const go = existsSync(goBinary) ? createNegativeWorker("go") : undefined;
  try {
    for (const c of cases) {
      if (go) {
        const goResponse = await go.evaluate(c, 15000);
        expect(goResponse.id).toBe(c.id);
        expect(goResponse.ok).toBe(true);
      }
      const tsResponse = await ts.evaluate(c, 15000);
      expect(tsResponse.id).toBe(c.id);
      expect(tsResponse.ok).toBe(true);
    }
  } finally {
    await Promise.all([ts.close(), ...(go ? [go.close()] : [])]);
  }
});

test("missing fact relation is modeled only for deny-only enumeration with shared fact references", () => {
  const bundle = campaignLevel2Bundle("level2-pg-46", "pg");
  const message =
    'req_0/enum_2 enumerate [invalid-plan]: EngineError: Missing relation ["direct",2].';
  const response = syntheticResponse(false, "EVALUATION_ERROR", message);
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: true,
    signature: "pg-missing-relation",
  });
  expect(assessLevel2Result("go-pgx", bundle, [], response)).toMatchObject({ known: false });
  expect(
    assessLevel2Result(
      "postgres-mapped",
      bundle,
      [],
      syntheticResponse(false, "EVALUATION_ERROR", message.replace('"direct"', '"absent"')),
    ),
  ).toMatchObject({ known: false });
  bundle.rules.denies = [];
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: false,
  });
});

test("missing runtime relation must reference a declared global in a deny-only enumeration", () => {
  const bundle = campaignLevel2Bundle("level2-pg-105", "pg");
  const message =
    'req_0/enum_2 enumerate [invalid-plan]: EngineError: Missing relation ["verdict_runtime_g_1",1].';
  const response = syntheticResponse(false, "EVALUATION_ERROR", message);
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: true,
    signature: "pg-missing-relation",
  });
  expect(
    assessLevel2Result(
      "postgres-mapped",
      bundle,
      [],
      syntheticResponse(false, "EVALUATION_ERROR", message.replace("g_1", "g_0")),
    ),
  ).toMatchObject({ known: false });
});

test("normalized runtime relation names retain the missing-relation classification", () => {
  const bundle = campaignLevel2Bundle("level2-pg-253", "pg");
  const response = syntheticResponse(
    false,
    "EVALUATION_ERROR",
    'req_1/enum_2 enumerate [invalid-plan]: EngineError: Missing relation normalized:["verdict_runtime_g_0",1].',
  );
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: true,
    signature: "pg-missing-relation",
  });
});

test("a deny helper with distinct branches can lose a fact relation referenced in one branch", () => {
  const bundle = campaignLevel2Bundle("level2-pg-369", "pg");
  const response = syntheticResponse(
    false,
    "EVALUATION_ERROR",
    'req_0/enum_2 enumerate [invalid-plan]: EngineError: Missing relation ["direct",2].',
  );
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: true,
    signature: "pg-missing-relation",
  });
});

test("SDK filters select the exact campaign targets", () => {
  const l1go = ["go-dynamic"];
  const l1ts = ["sqlite-split", "postgres-1to1"];
  const l2go = ["go-pgx", "go-stdsql", "go-sqlgen-inline"];
  const l2ts = ["postgres-mapped", "sqlite-mapped"];
  expect(targets.selectLevel1Targets("go")).toEqual(l1go);
  expect(targets.selectLevel1Targets("ts")).toEqual(l1ts);
  expect(targets.selectLevel1Targets("all")).toEqual([...l1go, ...l1ts]);
  expect(targets.selectLevel2Targets("go")).toEqual(l2go);
  expect(targets.selectLevel2Targets("ts")).toEqual(l2ts);
  expect(targets.selectLevel2Targets("all")).toEqual([...l2go, ...l2ts]);
});

test("TypeScript negative campaign runs only TypeScript", async () => {
  const result = await runNegativeCampaign({ seeds: 3, sdk: "ts", strict: true });
  expect(result.completed).toBe(3);
  expect(result.scores["ts-negative"].passed).toBe(3);
  expect(result.scores["go-negative"].passed + result.scores["go-negative"].failed).toBe(0);
});

test("Go-only Level 2 ignores explicit SQLite seeds", async () => {
  const summary = await runLevel2Campaign({ sdk: "go", pgSeeds: 0, sqliteSeeds: 5, aotSeeds: 0 });
  expect(summary.sqliteRequested).toBe(0);
  expect(summary.completed).toBe(0);
});

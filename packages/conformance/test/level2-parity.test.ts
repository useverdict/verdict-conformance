import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { evaluateBundle, validateSemanticBundle } from "@useverdict/oracle";
import type { SemanticBundle, WorkerResponse } from "@useverdict/oracle";
import { expect, test } from "vitest";
import { generateBundle } from "../src/generator.js";
import { assessLevel2Result, campaignLevel2Bundle } from "../src/level2.js";
import { diffRequestResults } from "../src/worker.js";
import type { TargetRequestResult } from "../src/worker.js";
import { crossOperationMismatch } from "../src/level1.js";
import {
  declaresUntypedTableArg,
  generateNegativeCase,
  NegativeWatchdogError,
  NegativeWorker,
} from "../src/negative.js";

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

test("Level 2 samples @context declarations while Level 1 and allowContext overrides are respected", () => {
  let pureTableBacked = 0;
  let withContext = 0;

  for (let i = 0; i < 80; i++) {
    const bundle = generateBundle({
      seed: `l2-context-sample-${i}`,
      level: "physical-sql",
      dialect: "pg",
      mappedTimestamptzInt: true,
    });
    const contextPreds = bundle.declarations.predicates.filter((p) => p.acceptContext);
    if (contextPreds.length === 0) {
      pureTableBacked++;
      expect(bundle.renderedPolicyVd).not.toContain("@context");
      for (const req of bundle.requests) {
        expect(req.contextFacts).toEqual([]);
      }
    } else {
      withContext++;
      const direct = bundle.declarations.predicates.find((p) => p.name === "direct");
      expect(direct?.acceptContext).toBe(true);
      expect(bundle.renderedPolicyVd).toContain("@context");
    }
  }

  expect(pureTableBacked).toBeGreaterThan(15);
  expect(withContext).toBeGreaterThan(15);

  for (let i = 0; i < 20; i++) {
    const l1Default = generateBundle({ seed: `l1-context-${i}`, level: "deductive" });
    expect(l1Default.declarations.predicates.find((p) => p.name === "direct")?.acceptContext).toBe(
      true,
    );

    const l1Disabled = generateBundle({
      seed: `l1-no-context-${i}`,
      level: "deductive",
      allowContext: false,
    });
    expect(l1Disabled.declarations.predicates.some((p) => p.acceptContext)).toBe(false);
    expect(l1Disabled.renderedPolicyVd).not.toContain("@context");
    for (const req of l1Disabled.requests) {
      expect(req.contextFacts).toEqual([]);
    }

    const l2Disabled = generateBundle({
      seed: `l2-no-context-${i}`,
      level: "physical-sql",
      allowContext: false,
    });
    expect(l2Disabled.declarations.predicates.some((p) => p.acceptContext)).toBe(false);
    expect(l2Disabled.renderedPolicyVd).not.toContain("@context");
    for (const req of l2Disabled.requests) {
      expect(req.contextFacts).toEqual([]);
    }

    const l2Enabled = generateBundle({
      seed: `l2-with-context-${i}`,
      level: "physical-sql",
      allowContext: true,
    });
    expect(l2Enabled.declarations.predicates.find((p) => p.name === "direct")?.acceptContext).toBe(
      true,
    );
    expect(l2Enabled.renderedPolicyVd).toContain("@context");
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

  // Graduated TS signatures report exact diagnostics while remaining fatal.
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
  ).toMatchObject({ known: false, signature: "sqlite-subquery-comparison" });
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
  ).toMatchObject({ known: false, signature: "pg-clause-scope" });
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
    if (c.mutation === "bigint-entity") expect(c.policyVd).toContain('actor: "bigint"');
    if (declaresUntypedTableArg(c.policyVd)) untyped++;
  }
  expect(mutations).toContain("bigint-entity");
  expect(mutations).toContain("zero-arity");
  expect(mutations).toContain("excess-arity");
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

test("missing fact relation is modeled only for deny-only enumeration with shared fact references", () => {
  const bundle = campaignLevel2Bundle("level2-pg-37", "pg");
  const message =
    'req_0/enum_2 enumerate [invalid-plan]: EngineError: Missing relation ["direct",2].';
  const response = syntheticResponse(false, "EVALUATION_ERROR", message);
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: false,
    signature: "pg-missing-relation",
  });
  expect(assessLevel2Result("go-pgx", bundle, [], response)).toMatchObject({
    known: false,
    signature: "evaluation_error",
  });
  expect(
    assessLevel2Result(
      "postgres-mapped",
      bundle,
      [],
      syntheticResponse(false, "EVALUATION_ERROR", message.replace('"direct"', '"absent"')),
    ),
  ).toMatchObject({ known: false, signature: "evaluation_error" });
  bundle.rules.denies = [];
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: false,
    signature: "evaluation_error",
  });
});

test("missing runtime relation must reference a declared global in a deny-only enumeration", () => {
  const bundle = campaignLevel2Bundle("level2-pg-262", "pg");
  const message =
    'req_0/enum_2 enumerate [invalid-plan]: EngineError: Missing relation ["verdict_runtime_g_1",1].';
  const response = syntheticResponse(false, "EVALUATION_ERROR", message);
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: false,
    signature: "pg-missing-relation",
  });
  expect(
    assessLevel2Result(
      "postgres-mapped",
      bundle,
      [],
      syntheticResponse(false, "EVALUATION_ERROR", message.replace("g_1", "g_0")),
    ),
  ).toMatchObject({ known: false, signature: "evaluation_error" });
});

test("normalized runtime relation names retain the missing-relation classification", () => {
  const bundle = campaignLevel2Bundle("level2-pg-349", "pg");
  const response = syntheticResponse(
    false,
    "EVALUATION_ERROR",
    'req_1/enum_2 enumerate [invalid-plan]: EngineError: Missing relation normalized:["verdict_runtime_g_0",1].',
  );
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: false,
    signature: "pg-missing-relation",
  });
});

test("a deny helper with distinct branches can lose a fact relation referenced in one branch", () => {
  const bundle = campaignLevel2Bundle("level2-pg-56", "pg");
  const response = syntheticResponse(
    false,
    "EVALUATION_ERROR",
    'req_0/enum_2 enumerate [invalid-plan]: EngineError: Missing relation ["direct",2].',
  );
  expect(assessLevel2Result("postgres-mapped", bundle, [], response)).toMatchObject({
    known: false,
    signature: "pg-missing-relation",
  });
});

test("Level 2 pg-outer-column-initplan and sqlite-bigint-global are fatal with exact signatures", () => {
  const workspaceRoot = resolve(import.meta.dirname, "../../..");

  const initPlanBundle = JSON.parse(
    readFileSync(
      resolve(workspaceRoot, "reproducers/ts-0.3.0-alpha.0/pg-outer-column-initplan.json"),
      "utf8",
    ),
  ) as SemanticBundle;
  const initExpected = evaluateBundle(initPlanBundle);
  const initActual = structuredClone(initExpected);
  initActual[0]!.operations[0]!.result = { kind: "values", values: [] };
  expect(
    assessLevel2Result("postgres-mapped", initPlanBundle, initExpected, {
      id: initPlanBundle.seed,
      ok: true,
      requests: initActual,
    }),
  ).toMatchObject({ known: false, signature: "pg-outer-column-initplan" });

  const bigintBundle = JSON.parse(
    readFileSync(
      resolve(workspaceRoot, "reproducers/ts-0.3.0-alpha.0/sqlite-bigint-global.json"),
      "utf8",
    ),
  ) as SemanticBundle;
  const bigintExpected = evaluateBundle(bigintBundle);
  const bigintActual = structuredClone(bigintExpected);
  bigintActual[0]!.operations[0]!.result = { kind: "tuples", tuples: [] };
  expect(
    assessLevel2Result("sqlite-mapped", bigintBundle, bigintExpected, {
      id: bigintBundle.seed,
      ok: true,
      requests: bigintActual,
    }),
  ).toMatchObject({ known: false, signature: "sqlite-bigint-global" });
});

test("extended mapped proofs stay typed when no direct grant survives projection", () => {
  const bundle = campaignLevel2Bundle("18", "pg", true);
  const results = evaluateBundle(bundle);
  for (const [r, request] of bundle.requests.entries()) {
    const proofs = request.operations.filter((op) => op.kind === "prove");
    expect(proofs.length).toBeGreaterThan(1);
    expect(results[r]!.operations.find((op) => op.id === "prove_missing")?.result).toEqual({
      kind: "boolean",
      value: false,
    });
    const paired = request.operations.find((op) => op.kind === "sql.exists" && op.pairs);
    if (paired?.kind !== "sql.exists") throw new Error("Missing paired operation");
    expect(new Set(paired.pairs!.map((pair) => JSON.stringify(pair[0]))).size).toBe(2);
  }
});

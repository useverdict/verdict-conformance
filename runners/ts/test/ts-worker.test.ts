import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import * as language from "@useverdict/language";
vi.mock("@useverdict/language", { spy: true });
import { evaluateBundle } from "@useverdict/oracle";
import type { SemanticBundle, WorkerResponse } from "@useverdict/oracle";
import { diffRequestResults, generateBundle } from "verdict-conformance-fuzzer";
import {
  Postgres1to1Worker,
  PostgresMappedWorker,
  evaluateNegativeVd,
  evaluateWithPostgresMapped,
  evaluateWithSqliteMapped,
  evaluateWithSqliteSplit,
  isLevel1SupportedByTs,
  isLevel2SupportedByTs,
  resolvePostgresUrl,
} from "../src/index.js";
import type { NegativeVdResponse, TsBackend, TsLevel2Backend } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = resolve(here, "../dist/cli.js");

async function isPostgresAvailable(): Promise<boolean> {
  if (!process.env.CI || process.env.VERDICT_TEST_POSTGRES_URL) {
    return true;
  }
  const client = new pg.Client({ connectionString: resolvePostgresUrl() });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Seeds in the `l1-parity-*` scan that trigger genuine upstream bugs in `@useverdict/*@0.3.0`
 * (kept `supported: true` in `isLevel1SupportedByTs` so conformance campaigns continue reporting them):
 * - `l1-parity-41`, `l1-parity-59`, `l1-parity-64`, `l1-parity-144`: `client.sql.isAuthorized` throws
 *   `EngineError [clause-scope]: Clause goal must use the clause scope` on disjunctive recursive rules.
 * - `l1-parity-149`: `client.sql.isAuthorized` emits `NOT EXISTS (WITH RECURSIVE "verdict_outer_column" ...)`
 *   causing PostgreSQL to cache the first row's outer column in an InitPlan across outer rows.
 */
const KNOWN_UPSTREAM_0_3_0_ALPHA_1_BUG_SEEDS = new Set([
  "l1-parity-41",
  "l1-parity-59",
  "l1-parity-64",
  "l1-parity-144",
  "l1-parity-149",
]);

function collectEligibleLevel1Bundles(
  targetCount: number,
  prefix = "ts-l1",
  excludeSeeds: ReadonlySet<string> = new Set(),
): SemanticBundle[] {
  const bundles: SemanticBundle[] = [];
  for (let i = 0; bundles.length < targetCount && i < targetCount * 20; i++) {
    const seed = `${prefix}-${i}`;
    if (excludeSeeds.has(seed)) continue;
    const bundle = generateBundle({ seed, level: "deductive" });
    if (isLevel1SupportedByTs(bundle).supported) {
      bundles.push(bundle);
    }
  }
  return bundles;
}

function collectEligibleLevel2Bundles(
  backend: TsLevel2Backend,
  targetCount: number,
  prefix: string,
  excludeSeeds: ReadonlySet<string> = new Set(),
): SemanticBundle[] {
  const bundles: SemanticBundle[] = [];
  for (let i = 0; bundles.length < targetCount && i < targetCount * 40; i++) {
    const seed = `${prefix}-${i}`;
    if (excludeSeeds.has(seed)) continue;
    const bundle = generateBundle({ seed, level: "physical-sql" });
    if (isLevel2SupportedByTs(bundle, backend).supported) {
      bundles.push(bundle);
    }
  }
  return bundles;
}

function runNegativeStdioWorker(
  lines: readonly string[],
): Promise<{ responses: NegativeVdResponse[]; exitCode: number | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cliPath, "--negative-stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    const responses: NegativeVdResponse[] = [];
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      responses.push(JSON.parse(line) as NegativeVdResponse);
    });
    child.on("error", rejectPromise);
    child.on("close", (exitCode) => {
      if (exitCode !== 0) {
        rejectPromise(new Error(`Negative worker exited with code ${exitCode}: ${stderr}`));
        return;
      }
      resolvePromise({ responses, exitCode });
    });
    for (const line of lines) {
      child.stdin.write(`${line}\n`);
    }
    child.stdin.end();
  });
}

function runStdioWorker(
  backend: TsBackend,
  requests: { id: string; bundle: SemanticBundle }[],
): Promise<{ responses: WorkerResponse[]; childPid: number; exitCode: number | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [cliPath, "--stdio", "--backend", backend], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const childPid = child.pid ?? 0;
    let stderr = "";
    const responses: WorkerResponse[] = [];
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      responses.push(JSON.parse(line) as WorkerResponse);
    });
    child.on("error", rejectPromise);
    child.on("close", (exitCode) => {
      if (exitCode !== 0) {
        rejectPromise(new Error(`Worker exited with code ${exitCode}: ${stderr}`));
        return;
      }
      resolvePromise({ responses, childPid, exitCode });
    });
    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

describe("verdict-conformance-ts-worker", () => {
  it("enforces exact Level 1 capability boundaries for @useverdict/*@0.3.0", () => {
    const eligible = collectEligibleLevel1Bundles(1, "cap-ok")[0]!;
    expect(isLevel1SupportedByTs(eligible, "sqlite-split")).toEqual({ supported: true });
    expect(isLevel1SupportedByTs(eligible, "postgres-1to1")).toEqual({ supported: true });

    const level2 = generateBundle({ seed: "cap-l2", level: "physical-sql" });
    expect(isLevel1SupportedByTs(level2).supported).toBe(false);

    let tsBundle: SemanticBundle | undefined;
    let zeroArityBundle: SemanticBundle | undefined;
    const undefPredBundle = structuredClone(eligible);
    undefPredBundle.rules.helpers = undefPredBundle.rules.helpers.filter(
      (rule) => rule.head.predicate !== "link",
    );
    for (let i = 0; i < 300 && (!tsBundle || !zeroArityBundle || !undefPredBundle); i++) {
      const candidate = generateBundle({ seed: `cap-probe-${i}`, level: "deductive" });
      if (!tsBundle && candidate.capabilities.includes("timestamptz")) {
        tsBundle = candidate;
      }
      if (
        !zeroArityBundle &&
        !candidate.capabilities.includes("timestamptz") &&
        candidate.declarations.predicates.some((p) => p.argTypes.length === 0)
      ) {
        zeroArityBundle = candidate;
      }
    }
    expect(tsBundle).toBeDefined();
    expect(isLevel1SupportedByTs(tsBundle!).supported).toBe(false);
    expect(isLevel1SupportedByTs(tsBundle!).reason).toContain("timestamptz");

    expect(zeroArityBundle).toBeDefined();
    expect(isLevel1SupportedByTs(zeroArityBundle!).supported).toBe(false);
    expect(isLevel1SupportedByTs(zeroArityBundle!).reason).toContain("1..3");

    expect(undefPredBundle).toBeDefined();
    expect(isLevel1SupportedByTs(undefPredBundle!).supported).toBe(false);
    expect(isLevel1SupportedByTs(undefPredBundle!).reason).toContain("undefined:");

    let derivedNegBundle: SemanticBundle | undefined;
    for (let i = 0; i < 200 && !derivedNegBundle; i++) {
      const candidate = generateBundle({
        seed: `cap-dneg-${i}`,
        level: "deductive",
        allowDerivedNegation: true,
      });
      const res = isLevel1SupportedByTs(candidate);
      if (!res.supported && res.reason?.includes("fact_only")) {
        derivedNegBundle = candidate;
      }
    }
    expect(derivedNegBundle).toBeDefined();
    expect(isLevel1SupportedByTs(derivedNegBundle!).reason).toContain("fact_only");
  });

  it("keeps genuine @useverdict/*@0.3.0 bugs visible instead of hiding them in capability filtering", () => {
    // 1. sqlite-split int64 bigint runtime binding bound as TEXT -> wrong comparison result
    expect(
      isLevel1SupportedByTs(
        generateBundle({ seed: "diag-39", level: "deductive" }),
        "sqlite-split",
      ),
    ).toEqual({ supported: true });
    expect(
      isLevel1SupportedByTs(
        generateBundle({ seed: "diag-70", level: "deductive" }),
        "sqlite-split",
      ),
    ).toEqual({ supported: true });
    // 2. postgres-1to1 client.sql.isAuthorized row-order-dependent InitPlan bug on recursive deny
    expect(
      isLevel1SupportedByTs(
        generateBundle({ seed: "l1-parity-149", level: "deductive" }),
        "postgres-1to1",
      ),
    ).toEqual({ supported: true });
    // 3. postgres-1to1 client.sql.isAuthorized clause-scope crash on disjunctive recursive allow
    expect(
      isLevel1SupportedByTs(
        generateBundle({ seed: "diag-10", level: "deductive" }),
        "postgres-1to1",
      ),
    ).toEqual({ supported: true });
    // 4. postgres-1to1 historical unbound parameter regression (fixed in alpha.1)
    expect(
      isLevel1SupportedByTs(
        generateBundle({ seed: "diag-82", level: "deductive" }),
        "postgres-1to1",
      ),
    ).toEqual({ supported: true });
  });

  it("matches the oracle for the historical PostgreSQL parameter-count reproducer", async () => {
    if (!(await isPostgresAvailable())) return;
    const bundle = JSON.parse(
      readFileSync(
        resolve(here, "../../../reproducers/ts-0.3.0-alpha.0/pg-parameter-count.json"),
        "utf8",
      ),
    ) as SemanticBundle;
    const worker = new Postgres1to1Worker();
    try {
      expect(
        diffRequestResults(
          "oracle",
          evaluateBundle(bundle),
          "postgres-1to1",
          await worker.evaluate(bundle),
        ),
      ).toBeNull();
    } finally {
      await worker.close();
    }
  }, 30_000);

  it("matches @useverdict/oracle across 60 generated Level 1 bundles on both sqlite-split and postgres-1to1", async () => {
    const bundles = collectEligibleLevel1Bundles(
      60,
      "l1-parity",
      KNOWN_UPSTREAM_0_3_0_ALPHA_1_BUG_SEEDS,
    );
    expect(bundles).toHaveLength(60);

    // Ensure the sampled corpus genuinely covers int64-full and both correlated/semi-join sql.exists.
    expect(bundles.some((b) => b.capabilities.includes("int64-full"))).toBe(true);
    expect(
      bundles.some((b) =>
        b.requests.some((r) =>
          r.operations.some((op) => op.kind === "sql.exists" && op.correlated),
        ),
      ),
    ).toBe(true);
    expect(
      bundles.some((b) =>
        b.requests.some((r) =>
          r.operations.some((op) => op.kind === "sql.exists" && !op.correlated),
        ),
      ),
    ).toBe(true);

    const runPg = await isPostgresAvailable();
    const pgWorker = runPg ? new Postgres1to1Worker() : undefined;
    const scratchSchema = pgWorker?.schemaName;
    try {
      for (const bundle of bundles) {
        const expected = evaluateBundle(bundle);
        const sqliteActual = evaluateWithSqliteSplit(bundle);
        const sqliteDiff = diffRequestResults(
          "oracle",
          expected,
          `sqlite-split(${bundle.seed})`,
          sqliteActual,
        );
        expect(sqliteDiff, `seed=${bundle.seed}`).toBeNull();

        if (pgWorker) {
          const pgActual = await pgWorker.evaluate(bundle);
          const pgDiff = diffRequestResults(
            "oracle",
            expected,
            `postgres-1to1(${bundle.seed})`,
            pgActual,
          );
          expect(pgDiff, `seed=${bundle.seed}`).toBeNull();
        }
      }
    } finally {
      await pgWorker?.close();
    }

    if (scratchSchema) {
      // Verify scratch schema was dropped cleanly on close.
      const checkConn = new pg.Client({ connectionString: resolvePostgresUrl() });
      await checkConn.connect();
      try {
        const res = await checkConn.query(
          "SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1",
          [scratchSchema],
        );
        expect(res.rows).toHaveLength(0);
      } finally {
        await checkConn.end();
      }
    }
  }, 180_000);

  it("handles persistent NDJSON --stdio protocol and clean teardown on both backends", async () => {
    const eligible = collectEligibleLevel1Bundles(3, "cli-parity");
    let unsupported: SemanticBundle | undefined;
    for (let i = 0; i < 100 && !unsupported; i++) {
      const candidate = generateBundle({ seed: `cli-unsup-${i}`, level: "deductive" });
      if (!isLevel1SupportedByTs(candidate).supported) unsupported = candidate;
    }
    expect(unsupported).toBeDefined();

    const payload = [
      ...eligible.map((bundle, idx) => ({ id: `ok_${idx}`, bundle })),
      { id: "unsup_0", bundle: unsupported! },
    ];

    const runPg = await isPostgresAvailable();
    const backends: readonly ("sqlite-split" | "postgres-1to1")[] = runPg
      ? ["sqlite-split", "postgres-1to1"]
      : ["sqlite-split"];

    for (const backend of backends) {
      const { responses, childPid } = await runStdioWorker(backend, payload);
      expect(responses).toHaveLength(payload.length);

      for (let i = 0; i < eligible.length; i++) {
        const resp = responses[i]!;
        expect(resp.id).toBe(`ok_${i}`);
        expect(resp.ok).toBe(true);
        if (resp.ok) {
          const expected = evaluateBundle(eligible[i]!);
          expect(diffRequestResults("oracle", expected, backend, resp.requests)).toBeNull();
        }
      }

      const unsupResp = responses[eligible.length]!;
      expect(unsupResp.id).toBe("unsup_0");
      expect(unsupResp.ok).toBe(false);
      if (!unsupResp.ok) {
        expect(unsupResp.error.code).toBe("UNSUPPORTED_BUNDLE");
      }

      if (backend === "postgres-1to1") {
        const checkConn = new pg.Client({ connectionString: resolvePostgresUrl() });
        await checkConn.connect();
        try {
          const res = await checkConn.query(
            "SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE $1",
            [`fuzz_ts_${childPid}_%`],
          );
          expect(res.rows).toHaveLength(0);
        } finally {
          await checkConn.end();
        }
      }
    }
  }, 30_000);

  it("enforces exact Level 2 capability boundaries without masking upstream bugs", () => {
    const pgBundle = collectEligibleLevel2Bundles("postgres-mapped", 1, "l2-cap-pg")[0]!;
    const sqBundle = collectEligibleLevel2Bundles("sqlite-mapped", 1, "l2-cap-sq")[0]!;

    expect(isLevel2SupportedByTs(pgBundle, "postgres-mapped")).toEqual({ supported: true });
    expect(isLevel2SupportedByTs(pgBundle, "sqlite-mapped").supported).toBe(false);
    expect(isLevel2SupportedByTs(sqBundle, "sqlite-mapped")).toEqual({ supported: true });
    expect(isLevel2SupportedByTs(sqBundle, "postgres-mapped").supported).toBe(false);

    // Reject Level 1 deductive bundles
    const level1 = generateBundle({ seed: "l2-cap-l1", level: "deductive" });
    expect(isLevel2SupportedByTs(level1, "postgres-mapped").supported).toBe(false);
    expect(isLevel2SupportedByTs(level1, "sqlite-mapped").supported).toBe(false);

    // Reject timestamp mappings on identity columns.
    for (const tsSqlType of ["timestamptz", "timestamptz:s", "timestamptz:ms"]) {
      const mappedTs = structuredClone(pgBundle);
      mappedTs.physicalTables[0]!.columns[0]!.sqlType = tsSqlType;
      const res = isLevel2SupportedByTs(mappedTs, "postgres-mapped");
      expect(res.supported).toBe(false);
      expect(res.reason).toContain("timestamptz");
    }

    for (const [seed, sqlType] of [
      ["level2-pg-1", "timestamptz:ms"],
      ["level2-pg-2", "timestamptz:s"],
    ]) {
      const epochBundle = generateBundle({
        seed,
        level: "physical-sql",
        dialect: "pg",
        mappedTimestamptzInt: true,
      });
      expect(
        epochBundle.physicalTables.some((t) => t.columns.some((c) => c.sqlType === sqlType)),
      ).toBe(true);
      expect(isLevel2SupportedByTs(epochBundle, "postgres-mapped")).toEqual({ supported: true });
    }

    // Allow unmapped nullable deleted_at column of type timestamptz (used only with == null / != null)
    const unmappedDeletedAt = structuredClone(pgBundle);
    const deletedCol = unmappedDeletedAt.physicalTables[0]!.columns.find(
      (c) => c.name === "deleted_at",
    );
    expect(deletedCol).toBeDefined();
    deletedCol!.sqlType = "timestamptz";
    expect(isLevel2SupportedByTs(unmappedDeletedAt, "postgres-mapped")).toEqual({
      supported: true,
    });

    // Keep genuine Level 2 upstream bugs visible (never masked in capabilities.ts)
    expect(
      isLevel2SupportedByTs(
        generateBundle({ seed: "l2-probe-0", level: "physical-sql" }),
        "sqlite-mapped",
      ),
    ).toEqual({ supported: true });
    expect(
      isLevel2SupportedByTs(
        generateBundle({ seed: "l2-scan-0", level: "physical-sql" }),
        "postgres-mapped",
      ),
    ).toEqual({ supported: true });
    expect(
      isLevel2SupportedByTs(
        generateBundle({ seed: "l2-scan-31", level: "physical-sql" }),
        "postgres-mapped",
      ),
    ).toEqual({ supported: true });
  });

  it("matches @useverdict/oracle across generated Level 2 bundles on postgres-mapped and sqlite-mapped", async () => {
    // Seeds from the l2-probe-* scan that hit genuine upstream 0.3.0 bugs:
    // - postgres-mapped: l2-probe-48 (correlated sql.exists InitPlan caching, pg-outer-column-initplan)
    //   and l2-probe-79 (client.sql.isAuthorized clause-scope crash)
    // - sqlite-mapped: seeds with ordered scalar comparisons in sql.exists
    //   (EngineError [unsupported-subquery-comparison])
    const pgBundles = collectEligibleLevel2Bundles(
      "postgres-mapped",
      20,
      "l2-probe",
      new Set(["l2-probe-48", "l2-probe-79"]),
    );
    expect(pgBundles).toHaveLength(20);
    expect(pgBundles.some((b) => b.capabilities.includes("int64-full"))).toBe(true);
    expect(
      pgBundles.some((b) =>
        b.physicalTables.some((t) => t.columns.some((c) => c.sqlType === "uuid")),
      ),
    ).toBe(true);

    const runPg = await isPostgresAvailable();
    if (runPg) {
      const pgWorker = new PostgresMappedWorker();
      const scratchSchema = pgWorker.schemaName;
      try {
        const epochBundles = ["level2-pg-1", "level2-pg-2"].map((seed) =>
          generateBundle({
            seed,
            level: "physical-sql",
            dialect: "pg",
            mappedTimestamptzInt: true,
          }),
        );
        for (const bundle of [...pgBundles, ...epochBundles]) {
          const expected = evaluateBundle(bundle);
          const actual = await pgWorker.evaluate(bundle);
          const diff = diffRequestResults(
            "oracle",
            expected,
            `postgres-mapped(${bundle.seed})`,
            actual,
          );
          expect(diff, `seed=${bundle.seed}`).toBeNull();
        }
      } finally {
        await pgWorker.close();
      }

      const checkConn = new pg.Client({ connectionString: resolvePostgresUrl() });
      await checkConn.connect();
      try {
        const res = await checkConn.query(
          "SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1",
          [scratchSchema],
        );
        expect(res.rows).toHaveLength(0);
      } finally {
        await checkConn.end();
      }
    }

    // Exercise clean Level 2 sqlite-mapped seeds (including real sql.exists & sql.enumerate execution)
    // across both pure table-backed and @table + @context union seeds.
    const cleanSqliteSeeds = [
      "l2-probe-15",
      "l2-probe-21",
      "l2-probe-23",
      "l2-probe-95",
      "l2-probe-131",
      "l2-probe-137",
      "l2-probe-157",
      "l2-probe-201",
    ];
    for (const seed of cleanSqliteSeeds) {
      const bundle = generateBundle({ seed, level: "physical-sql" });
      expect(isLevel2SupportedByTs(bundle, "sqlite-mapped")).toEqual({ supported: true });
      const expected = evaluateBundle(bundle);
      const actual = evaluateWithSqliteMapped(bundle);
      const diff = diffRequestResults("oracle", expected, `sqlite-mapped(${seed})`, actual);
      expect(diff, `seed=${seed}`).toBeNull();
    }
  }, 120_000);

  it("resolves single-storage uuid physicalType for sql.exists and sql.enumerate on postgres-mapped", async () => {
    const runPg = await isPostgresAvailable();
    if (!runPg) return;

    const uid = "11111111-1111-4111-8111-111111111111";
    const docId = "22222222-2222-4222-8222-222222222222";
    const bundle: SemanticBundle = {
      version: 1,
      seed: "pg-mapped-uuid-only",
      level: "physical-sql",
      capabilities: ["core-deductive", "core-mapped-pg"],
      declarations: {
        entities: ["User", "Document"],
        predicates: [{ name: "direct", argTypes: ["User", "Document"], kind: "fact" }],
        globals: [],
        tables: [
          {
            predicate: "direct",
            tableName: "tbl_direct_0",
            columns: [
              { column: "c0", termType: "User" },
              { column: "c1", termType: "Document" },
            ],
          },
        ],
      },
      rules: {
        helpers: [],
        allows: [
          {
            id: "ra_0",
            head: {
              predicate: "allow",
              terms: [
                { kind: "var", name: "u0", typeName: "User" },
                { kind: "const", value: { kind: "string", value: "read" } },
                { kind: "var", name: "d0", typeName: "Document" },
              ],
            },
            body: {
              kind: "atom",
              predicate: "direct",
              terms: [
                { kind: "var", name: "u0", typeName: "User" },
                { kind: "var", name: "d0", typeName: "Document" },
              ],
            },
          },
        ],
        denies: [],
      },
      renderedPolicyVd:
        '@database("postgres")\n\n@table("tbl_direct_0", c0: "varchar", c1: "uuid") declare direct(User, Document);\n\nra_0: allow(u0, "read", d0) if direct(u0, d0);\n',
      groundFacts: [],
      physicalTables: [
        {
          tableName: "tbl_direct_0",
          columns: [
            { name: "c0", sqlType: "varchar", nullable: true },
            { name: "c1", sqlType: "uuid", nullable: true },
          ],
          rows: [
            {
              c0: { kind: "identity", entityType: "User", id: uid },
              c1: { kind: "identity", entityType: "Document", id: docId },
            },
          ],
        },
      ],
      requests: [
        {
          id: "req_0",
          runtimeBindings: {},
          contextFacts: [],
          operations: [
            {
              id: "sqle_0",
              kind: "sql.exists",
              correlated: false,
              actor: { kind: "identity", entityType: "User", id: uid },
              action: "read",
              candidateDomain: [{ kind: "identity", entityType: "Document", id: docId }],
            },
            {
              id: "sqlen_0",
              kind: "sql.enumerate",
              actor: { kind: "identity", entityType: "User", id: uid },
              action: "read",
              resourceType: "Document",
              candidateDomain: [{ kind: "identity", entityType: "Document", id: docId }],
            },
          ],
        },
      ],
    };

    const expected = evaluateBundle(bundle);
    const actual = await evaluateWithPostgresMapped(bundle);
    expect(diffRequestResults("oracle", expected, "postgres-mapped", actual)).toBeNull();
  }, 30_000);

  it("handles persistent NDJSON --stdio protocol and clean teardown on Level 2 backends", async () => {
    const pgBundle = collectEligibleLevel2Bundles("postgres-mapped", 2, "l2-probe");
    const sqBundle = generateBundle({ seed: "l2-probe-23", level: "physical-sql" });

    const runPg = await isPostgresAvailable();
    if (runPg) {
      const payload = [
        { id: "pg_0", bundle: pgBundle[0]! },
        { id: "pg_1", bundle: pgBundle[1]! },
        { id: "unsup_sq", bundle: sqBundle },
      ];
      const { responses, childPid } = await runStdioWorker("postgres-mapped", payload);
      expect(responses).toHaveLength(3);
      for (let i = 0; i < 2; i++) {
        const resp = responses[i]!;
        expect(resp.ok).toBe(true);
        if (resp.ok) {
          const expected = evaluateBundle(pgBundle[i]!);
          expect(
            diffRequestResults("oracle", expected, "postgres-mapped", resp.requests),
          ).toBeNull();
        }
      }
      expect(responses[2]!.ok).toBe(false);
      if (!responses[2]!.ok) {
        expect(responses[2]!.error.code).toBe("UNSUPPORTED_BUNDLE");
      }

      const checkConn = new pg.Client({ connectionString: resolvePostgresUrl() });
      await checkConn.connect();
      try {
        const res = await checkConn.query(
          "SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE $1",
          [`fuzz_ts_${childPid}_%`],
        );
        expect(res.rows).toHaveLength(0);
      } finally {
        await checkConn.end();
      }
    }

    const sqPayload = [
      { id: "sq_0", bundle: sqBundle },
      { id: "unsup_pg", bundle: pgBundle[0]! },
    ];
    const { responses: sqResponses } = await runStdioWorker("sqlite-mapped", sqPayload);
    expect(sqResponses).toHaveLength(2);
    expect(sqResponses[0]!.ok).toBe(true);
    if (sqResponses[0]!.ok) {
      expect(
        diffRequestResults(
          "oracle",
          evaluateBundle(sqBundle),
          "sqlite-mapped",
          sqResponses[0]!.requests,
        ),
      ).toBeNull();
    }
    expect(sqResponses[1]!.ok).toBe(false);
    if (!sqResponses[1]!.ok) {
      expect(sqResponses[1]!.error.code).toBe("UNSUPPORTED_BUNDLE");
    }
  }, 30_000);

  it("propagates unexpected internal exceptions during policy validation", () => {
    const error = new TypeError("unexpected internal exception");
    const parse = vi.spyOn(language, "parseProgram").mockImplementationOnce(() => {
      throw error;
    });
    try {
      expect(() => evaluateNegativeVd("declare direct(User, Document);")).toThrow(error);
    } finally {
      parse.mockRestore();
    }
  });

  it("rejects malformed .vd programs cleanly via evaluateNegativeVd and --negative-stdio", async () => {
    const malformedInputs = [
      "declare ;",
      "not valid verdict syntax {{{",
      '@database("postgres") declare p(User);',
      '@database("sqlite") @table("t", c0: "timestamptz") declare p(User); allow(u, "r", d) if p(u);',
      'allow(u, "read", d) if undefined_pred(u, d);',
      'declare p(User); allow(u, "read", d) if p(u) and not derived(u); derived(u) if p(u);',
      '@database("postgres") @table("t", c0: "text") @where(bad == $runtime) declare p(User);',
      'declare $x: int; allow(u, "read", d) if $x <',
      "\u0000\u0001\u0002",
    ];
    const validPolicy = 'declare direct(User, Document);\nallow(u, "read", d) if direct(u, d);\n';

    for (const bad of malformedInputs) {
      const res = evaluateNegativeVd(bad);
      expect(res.rejected, `expected rejection for: ${JSON.stringify(bad)}`).toBe(true);
      expect(res.errorMessage).toBeTruthy();
    }
    expect(evaluateNegativeVd(validPolicy)).toEqual({ rejected: false });

    const mappedPolicy =
      '@database("postgres") @table("direct", u: "text", d: "text") declare direct(User, Document); allow(u, "read", d) if direct(u, d);';
    const invalidInlineSql = "SELECT verdict.is_authorized(User($1::text), 'read')";
    expect(evaluateNegativeVd(mappedPolicy)).toEqual({ rejected: false });

    const lines = [
      ...malformedInputs.map((policyVd, idx) => JSON.stringify({ id: `bad_${idx}`, policyVd })),
      JSON.stringify({ id: "good_0", policyVd: validPolicy }),
      "{not valid json",
      JSON.stringify({ id: "bad_sql", policyVd: mappedPolicy, inlineSql: invalidInlineSql }),
    ];
    const { responses } = await runNegativeStdioWorker(lines);
    expect(responses).toHaveLength(lines.length);

    for (let i = 0; i < malformedInputs.length; i++) {
      const resp = responses[i]!;
      expect(resp.id).toBe(`bad_${i}`);
      expect(resp.ok).toBe(true);
      if (resp.ok) {
        expect(resp.rejected).toBe(true);
      }
    }
    const goodResp = responses[malformedInputs.length]!;
    expect(goodResp.id).toBe("good_0");
    expect(goodResp.ok).toBe(true);
    if (goodResp.ok) {
      expect(goodResp.rejected).toBe(false);
    }
    expect(responses[malformedInputs.length + 2]).toMatchObject({
      id: "bad_sql",
      ok: true,
      rejected: true,
    });
    const badJsonResp = responses[malformedInputs.length + 1]!;
    expect(badJsonResp.ok).toBe(false);
    if (!badJsonResp.ok) {
      expect(badJsonResp.error.code).toBe("INVALID_REQUEST");
    }
  }, 30_000);
});

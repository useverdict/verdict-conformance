import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { evaluateBundle } from "@useverdict/oracle";
import type { SemanticBundle, WorkerResponse } from "@useverdict/oracle";
import { diffRequestResults, generateBundle } from "verdict-conformance-fuzzer";
import {
  Postgres1to1Worker,
  evaluateWithSqliteSplit,
  isLevel1SupportedByTs,
  resolvePostgresUrl,
} from "../src/index.js";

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
 * Seeds in the `l1-parity-*` scan that trigger genuine upstream bugs in `@useverdict/*@0.3.0-alpha.0`
 * (kept `supported: true` in `isLevel1SupportedByTs` so conformance campaigns continue reporting them):
 * - `l1-parity-41`, `l1-parity-59`, `l1-parity-64`, `l1-parity-144`: `client.sql.exists` throws
 *   `EngineError [clause-scope]: Clause goal must use the clause scope` on disjunctive recursive rules.
 * - `l1-parity-149`: `client.sql.exists` emits `NOT EXISTS (WITH RECURSIVE "verdict_outer_column" ...)`
 *   causing PostgreSQL to cache the first row's outer column in an InitPlan across outer rows.
 */
const KNOWN_UPSTREAM_0_3_0_ALPHA_0_BUG_SEEDS = new Set([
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

function runStdioWorker(
  backend: "sqlite-split" | "postgres-1to1",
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
  it("enforces exact Level 1 capability boundaries for @useverdict/*@0.3.0-alpha.0", () => {
    const eligible = collectEligibleLevel1Bundles(1, "cap-ok")[0]!;
    expect(isLevel1SupportedByTs(eligible, "sqlite-split")).toEqual({ supported: true });
    expect(isLevel1SupportedByTs(eligible, "postgres-1to1")).toEqual({ supported: true });

    const level2 = generateBundle({ seed: "cap-l2", level: "physical-sql" });
    expect(isLevel1SupportedByTs(level2).supported).toBe(false);

    let tsBundle: SemanticBundle | undefined;
    let zeroArityBundle: SemanticBundle | undefined;
    let undefPredBundle: SemanticBundle | undefined;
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
      if (!undefPredBundle) {
        const res = isLevel1SupportedByTs(candidate);
        if (!res.supported && res.reason?.includes("undefined:")) {
          undefPredBundle = candidate;
        }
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

  it("keeps genuine @useverdict/*@0.3.0-alpha.0 bugs visible instead of hiding them in capability filtering", () => {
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
    // 2. postgres-1to1 client.sql.exists row-order-dependent InitPlan bug on recursive deny
    expect(
      isLevel1SupportedByTs(
        generateBundle({ seed: "l1-parity-149", level: "deductive" }),
        "postgres-1to1",
      ),
    ).toEqual({ supported: true });
    // 3. postgres-1to1 client.sql.exists clause-scope crash on disjunctive recursive allow
    expect(
      isLevel1SupportedByTs(
        generateBundle({ seed: "diag-10", level: "deductive" }),
        "postgres-1to1",
      ),
    ).toEqual({ supported: true });
    // 4. postgres-1to1 extra unbound parameter in pg_invalid_comparison (SQLSTATE 08P01)
    expect(
      isLevel1SupportedByTs(
        generateBundle({ seed: "diag-82", level: "deductive" }),
        "postgres-1to1",
      ),
    ).toEqual({ supported: true });
  });

  it("matches @useverdict/oracle across 60 generated Level 1 bundles on both sqlite-split and postgres-1to1", async () => {
    const bundles = collectEligibleLevel1Bundles(
      60,
      "l1-parity",
      KNOWN_UPSTREAM_0_3_0_ALPHA_0_BUG_SEEDS,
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
});

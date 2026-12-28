import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { evaluateBundle, validateSemanticBundle } from "@useverdict/oracle";
import type { TargetRequestResult } from "../src/worker.js";
import type { SemanticBundle } from "@useverdict/oracle";
import { assessLevel1Result, campaignBundle, crossOperationMismatch } from "../src/level1.js";
const workspaceRoot = resolve(import.meta.dirname, "../../..");

test("campaign cases preserve sequential requests and cross-operation parity", () => {
  for (let i = 0; i < 100; i++) {
    const bundle = campaignBundle(`level1-${i}`);
    expect(() => validateSemanticBundle(bundle)).not.toThrow();
    expect(bundle.requests.length).toBeGreaterThan(1);
    expect(crossOperationMismatch(bundle, evaluateBundle(bundle))).toBeNull();
  }
});

test("cross-operation checks reject an inconsistent authorization decision", () => {
  const bundle = campaignBundle("level1-1");
  const results = evaluateBundle(bundle);
  const request = bundle.requests[2]!;
  const operation = request.operations.find((op) => op.id === "parity_auth_0")!;
  const result = results[2]!.operations.find((op) => op.id === operation.id)!;
  if (result.result.kind !== "boolean") throw new Error("Expected authorize boolean");
  result.result.value = !result.result.value;
  expect(crossOperationMismatch(bundle, results)).toContain("disagrees with authorize");
});

test("unmodeled authorization mismatches remain unknown on every SDK target", () => {
  const bundle = campaignBundle("level1-1");
  const expected = evaluateBundle(bundle);
  const actual = structuredClone(expected);
  const operation = actual[0]!.operations[0]!;
  if (operation.result.kind !== "boolean") throw new Error("Expected authorize boolean");
  operation.result.value = !operation.result.value;
  for (const engine of ["go-dynamic", "sqlite-split", "postgres-1to1"] as const) {
    expect(
      assessLevel1Result(engine, bundle, expected, { id: bundle.seed, ok: true, requests: actual }),
    ).toMatchObject({ known: false, signature: "result-mismatch" });
  }
});

test("pg-outer-column-initplan classifies exact stale first-row sql.exists outcomes only on postgres-1to1", () => {
  const bundle = JSON.parse(
    readFileSync(
      resolve(workspaceRoot, "reproducers/ts-0.3.0-alpha.0/pg-outer-column-initplan.json"),
      "utf8",
    ),
  ) as SemanticBundle;
  // Add a third candidate ("z") and a deny on "same" to distinguish allow-cached, deny-cached, and arbitrary outcomes.
  const sqle = bundle.requests[0]!.operations[0]!;
  if (sqle.kind !== "sql.exists") throw new Error("Expected sql.exists");
  const docC = { kind: "identity" as const, entityType: "Document", id: "c" };
  const docSame = { kind: "identity" as const, entityType: "Document", id: "same" };
  const docZ = { kind: "identity" as const, entityType: "Document", id: "z" };
  sqle.candidateDomain = [docSame, docC, docZ]; // Canonical order is ["c", "same", "z"].
  const expected = evaluateBundle(bundle);
  expect(expected[0]!.operations[0]!.result).toEqual({ kind: "values", values: [docSame] });

  // Stale allow cached from first row ("c" -> false) yields [] even when correlated=false.
  const allowCached = structuredClone(expected);
  allowCached[0]!.operations[0]!.result = { kind: "values", values: [] };
  expect(
    assessLevel1Result("postgres-1to1", bundle, expected, {
      id: bundle.seed,
      ok: true,
      requests: allowCached,
    }),
  ).toMatchObject({ known: false, signature: "pg-outer-column-initplan" });

  // The same discrepancy on go-dynamic or sqlite-split must remain fatal.
  for (const engine of ["go-dynamic", "sqlite-split"] as const) {
    expect(
      assessLevel1Result(engine, bundle, expected, {
        id: bundle.seed,
        ok: true,
        requests: allowCached,
      }),
    ).toMatchObject({ known: false, signature: "result-mismatch" });
  }

  // Returning an arbitrary candidate ("z") when first row ("c") is not allowed must remain unknown.
  const arbitrary = structuredClone(expected);
  arbitrary[0]!.operations[0]!.result = { kind: "values", values: [docZ] };
  expect(
    assessLevel1Result("postgres-1to1", bundle, expected, {
      id: bundle.seed,
      ok: true,
      requests: arbitrary,
    }),
  ).toMatchObject({ known: false, signature: "result-mismatch" });

  // When first row ("a") is allowed and second row ("same") is denied, allow-cached yields ["a", "z"] (not all 3).
  const docA = { kind: "identity" as const, entityType: "Document", id: "a" };
  const multi = structuredClone(bundle);
  multi.rules.allows = [
    {
      id: "ra_a",
      head: {
        predicate: "allow",
        terms: [
          { kind: "const", value: { kind: "identity", entityType: "User", id: "café" } },
          { kind: "const", value: { kind: "string", value: "write" } },
          { kind: "const", value: docA },
        ],
      },
    },
  ];
  multi.rules.denies = [
    {
      id: "rd_same",
      head: {
        predicate: "deny",
        terms: [
          { kind: "const", value: { kind: "identity", entityType: "User", id: "café" } },
          { kind: "const", value: { kind: "string", value: "write" } },
          { kind: "const", value: docSame },
        ],
      },
    },
  ];
  const multiSqle = multi.requests[0]!.operations[0]!;
  if (multiSqle.kind !== "sql.exists") throw new Error("Expected sql.exists");
  multiSqle.correlated = false;
  multiSqle.candidateDomain = [docA, docSame, docZ];
  const multiExpected = evaluateBundle(multi);
  const partialAllowCached = structuredClone(multiExpected);
  partialAllowCached[0]!.operations[0]!.result = { kind: "values", values: [docA, docZ] };
  expect(
    assessLevel1Result("postgres-1to1", multi, multiExpected, {
      id: multi.seed,
      ok: true,
      requests: partialAllowCached,
    }),
  ).toMatchObject({ known: false, signature: "pg-outer-column-initplan" });
});

test("fixed PostgreSQL parameter-count and clause-scope errors are fatal with exact signatures", () => {
  expect(
    assessLevel1Result("postgres-1to1", campaignBundle("level1-9"), [], {
      id: "probe",
      ok: false,
      error: {
        code: "EVALUATION_ERROR",
        message: "enumerate [08P01] bind message supplies 2 parameters, but requires 1",
      },
    }),
  ).toMatchObject({ known: false, signature: "pg-parameter-count" });

  expect(
    assessLevel1Result("postgres-1to1", campaignBundle("level1-9"), [], {
      id: "probe-clause",
      ok: false,
      error: {
        code: "EVALUATION_ERROR",
        message: "sql.exists [clause-scope] Clause goal must use the clause scope",
      },
    }),
  ).toMatchObject({ known: false, signature: "pg-clause-scope" });
});

test("fixed SQLite bigint-global regressions are fatal with exact signature on sqlite-split", () => {
  const bundle = JSON.parse(
    readFileSync(
      resolve(workspaceRoot, "reproducers/ts-0.3.0-alpha.0/sqlite-bigint-global.json"),
      "utf8",
    ),
  ) as SemanticBundle;
  const expected = evaluateBundle(bundle);
  expect(expected[0]!.operations[0]!.result).toMatchObject({ kind: "tuples" });
  const actual = structuredClone(expected);
  actual[0]!.operations[0]!.result = { kind: "tuples", tuples: [] };

  expect(
    assessLevel1Result("sqlite-split", bundle, expected, {
      id: bundle.seed,
      ok: true,
      requests: actual,
    }),
  ).toMatchObject({ known: false, signature: "sqlite-bigint-global" });
  expect(
    assessLevel1Result("postgres-1to1", bundle, expected, {
      id: bundle.seed,
      ok: true,
      requests: actual,
    }),
  ).toMatchObject({ known: false, signature: "result-mismatch" });
});

test("Level 1 deny-only enumeration missing fact relation regression is fatal with exact signature", () => {
  const bundle = campaignBundle("level1-2");
  const response = {
    id: bundle.seed,
    ok: false as const,
    error: {
      code: "EVALUATION_ERROR",
      message: 'req_0/enum_2 enumerate [invalid-plan]: EngineError: Missing relation ["direct",2].',
    },
  };
  expect(assessLevel1Result("postgres-1to1", bundle, [], response)).toMatchObject({
    known: false,
    signature: "pg-missing-relation",
  });
  expect(assessLevel1Result("go-dynamic", bundle, [], response)).toMatchObject({
    known: false,
    signature: "evaluation_error",
  });
});

test("checks optional proof certificates and paired fragment results", () => {
  const bundle = campaignBundle("extended", false, true);
  const expected = evaluateBundle(bundle);
  const request = bundle.requests[0]!;
  const proof = request.operations.findIndex((op) => op.kind === "prove");
  const fragments = request.operations.filter((op) => op.kind === "sql.exists" && op.mode);
  expect(fragments).toHaveLength(4);
  const actual = structuredClone(expected);
  const entry = actual[0]!.operations[proof]!;
  entry.result = { kind: "proof", value: true, steps: [] };
  expect(
    assessLevel1Result("sdk", bundle, expected, { id: "r", ok: true, requests: actual }),
  ).not.toBeNull();
  const skipped: TargetRequestResult[] = structuredClone(expected);
  for (const [r, req] of bundle.requests.entries()) {
    for (const [o, op] of req.operations.entries()) {
      if (op.kind === "prove" || (op.kind === "sql.exists" && op.mode))
        skipped[r]!.operations[o]!.result = { kind: "unsupported", reason: "execution failed" };
    }
  }
  expect(
    assessLevel1Result("sdk", bundle, expected, { id: "r", ok: true, requests: skipped }),
  ).not.toBeNull();
  for (const [r, req] of bundle.requests.entries()) {
    for (const [o, op] of req.operations.entries()) {
      if (op.kind === "prove" || (op.kind === "sql.exists" && op.mode))
        skipped[r]!.operations[o]!.result = {
          kind: "unsupported",
          reason: op.kind === "prove" ? "prove-unsupported" : "paired-exists-unsupported",
        };
    }
  }
  expect(
    assessLevel1Result("sdk", bundle, expected, { id: "r", ok: true, requests: skipped }),
  ).toBeNull();
  const mismatch = structuredClone(expected);
  mismatch[0]!.operations.find((op) => op.id === fragments[0]!.id)!.result = {
    kind: "tuples",
    tuples: [],
  };
  const output = expected[0]!.operations.find((op) => op.id === fragments[0]!.id)!.result;
  expect(output.kind === "tuples" && output.tuples.length > 0).toBe(true);
  expect(crossOperationMismatch(bundle, mismatch)).not.toBeNull();
});

test("composes two fragments after host parameters and checks the returned offsets", async () => {
  const { composeExistsFragments } = await import("../src/level1.js");
  const op = campaignBundle("0", false, true).requests[0]!.operations.find(
    (op) => op.kind === "sql.exists" && op.mode,
  );
  if (op?.kind !== "sql.exists") throw new Error("Missing paired operation");
  const starts: number[] = [];
  const compile = (action: string, startParameter: number) => {
    starts.push(startParameter);
    return {
      sql: `$${startParameter}`,
      parameters: [action],
      startParameter,
      nextParameter: startParameter + 1,
    };
  };
  const result = composeExistsFragments(op, ["actor", "resource"], compile);
  expect(starts).toEqual([3, 4]);
  expect(result.parameters).toEqual(["actor", "resource", ...op.fragments!.map((f) => f.action)]);
  expect(result.sql).toEqual(["$3", "$4"]);
  expect(() =>
    composeExistsFragments(op, ["host"], (action, start) => ({
      ...compile(action, start),
      sql: "$1",
    })),
  ).toThrow();
  expect(() =>
    composeExistsFragments(op, [], (action, start) => ({
      ...compile(action, start),
      nextParameter: start,
    })),
  ).toThrow();
});

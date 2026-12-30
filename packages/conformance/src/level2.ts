import { evaluateBundle } from "@useverdict/oracle";
import type { RequestResult, SemanticBundle } from "@useverdict/oracle";
import { generateBundle } from "./generator.js";
import type { TargetWorkerResponse } from "./worker.js";

import {
  crossOperationMismatch,
  compareCampaignResults,
  isOptionalSkip,
  isBigintComparison,
  isMissingRelationRegression,
  isOuterColumnInitPlanRegression,
} from "./level1.js";
import type { Failure as Level2Failure } from "./level1.js";
/**
 * Build one SDK Level 2 campaign bundle: PostgreSQL or SQLite mapped physical tables
 * (including mapped `timestamptz:s`/`timestamptz:ms` on logical `int` for PG seeds) with
 * cross-operation `authorize` parity checks appended per filter candidate.
 */
export function campaignLevel2Bundle(
  seed: string,
  dialect: "pg" | "sqlite",
  extendedOperations = false,
  includeProve = false,
): SemanticBundle {
  const bundle = generateBundle({
    seed,
    extendedOperations,
    includeProve,
    level: "physical-sql",
    dialect,
    mappedTimestamptzInt: true,
  });
  for (const request of bundle.requests) {
    const filter = request.operations.find((op) => op.kind === "filter");
    if (!filter || filter.kind !== "filter") throw new Error(`Missing filter operation in ${seed}`);
    const seen = new Set<string>();
    let parity = 0;
    for (const resource of filter.candidates) {
      const key = JSON.stringify(resource);
      if (seen.has(key)) continue;
      seen.add(key);
      request.operations.push({
        id: `parity_auth_${parity++}`,
        kind: "authorize",
        actor: filter.actor,
        action: filter.action,
        resource,
      });
    }
  }
  return bundle;
}

export function generateLevel2Bundle(
  seed: string,
  dialect: "pg" | "sqlite",
  options: { includeProve?: boolean } = {},
) {
  return campaignLevel2Bundle(seed, dialect, false, options.includeProve);
}

/**
 * Classify a Level 2 SDK discrepancy against the reference results. Returns null when the engine agrees.
 *
 * Zero bug masking: only the tightly modeled, documented upstream regressions are `known`;
 * every other difference (including every `verdict-go` difference) stays unknown and fatal.
 */
export function assessLevel2Result(
  engine: string,
  bundle: SemanticBundle,
  expected: RequestResult[],
  response: TargetWorkerResponse,
  reference = evaluateBundle,
): Level2Failure | null {
  if (!response.ok) return classifyLevel2Error(engine, bundle, response.error);
  const allowUnsupported = engine === "go-sqlgen-inline";
  const detail = compareCampaignResults(
    bundle,
    expected,
    engine,
    response.requests,
    allowUnsupported,
  );
  const intra = crossOperationMismatch(bundle, response.requests, allowUnsupported);
  if (allowUnsupported) {
    for (const [r, request] of response.requests.entries()) {
      for (const [o, output] of request.operations.entries()) {
        if (output.result.kind !== "unsupported") continue;
        const op = bundle.requests[r]?.operations[o];
        const reason = output.result.reason;
        if (isOptionalSkip(op, reason)) continue;
        if (
          !(
            reason === "context-relation" &&
            (op?.kind === "sql.exists" || op?.kind === "sql.enumerate")
          ) &&
          !(reason === "mixed-storage-authorized-ids" && op?.kind === "sql.enumerate")
        ) {
          return {
            signature: "unexpected-unsupported-operation",
            detail: `${request.id}/${output.id}: ${reason}`,
            known: false,
          };
        }
      }
    }
  }
  if (!detail && !intra) return null;
  if (
    engine === "postgres-mapped" &&
    detail &&
    isOuterColumnInitPlanRegression(bundle, expected, response.requests, reference)
  ) {
    return { signature: "pg-outer-column-initplan", detail, known: false };
  }
  if (
    engine === "sqlite-mapped" &&
    isBigintComparison(bundle, expected, response.requests, reference)
  ) {
    return {
      signature: "sqlite-bigint-global",
      detail: detail ?? intra!,
      known: false,
    };
  }
  return { signature: "result-mismatch", detail: detail ?? intra!, known: false };
}

function classifyLevel2Error(
  engine: string,
  bundle: SemanticBundle,
  error: { code: string; message: string },
): Level2Failure {
  const { code, message } = error;
  if (engine === "postgres-mapped") {
    if (
      /sql\.exists.*clause-scope|sql\.exists.*Clause goal must use the clause scope/s.test(message)
    ) {
      return { signature: "pg-clause-scope", detail: message, known: false };
    }
    if (
      /(?:authorize|enumerate|filter|query|sql\.exists|sql\.enumerate).*\[(?:08P01|sql-query-failed)\].*bind message supplies .* parameters.*requires/s.test(
        message,
      )
    ) {
      return { signature: "pg-parameter-count", detail: message, known: false };
    }
    if (isMissingRelationRegression(bundle, code, message))
      return { signature: "pg-missing-relation", detail: message, known: false };
    return {
      signature: code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
      detail: message,
      known: false,
    };
  }
  if (engine === "sqlite-mapped") {
    if (message.includes("unsupported-subquery-comparison")) {
      return { signature: "sqlite-subquery-comparison", detail: message, known: false };
    }
    return {
      signature: code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
      detail: message,
      known: false,
    };
  }
  if (code === "UNSUPPORTED_CAPABILITY") {
    if (engine === "go-sqlgen-inline" && message.startsWith("sqlgen ")) {
      // sqlgen template expansion boundary (e.g. policies reaching @context predicates);
      // counted as a clean skip by the caller, never a silent pass.
      return { signature: "sqlgen-unsupported-capability", detail: message, known: false };
    }
    return { signature: "go-unsupported-capability", detail: message, known: false };
  }
  if (
    engine === "go-sqlgen-inline" &&
    message.includes("operator does not exist: text = uuid") &&
    isEmptyAllowUuidEnumerate(bundle)
  ) {
    return { signature: "sqlgen-empty-allow-uuid", detail: message, known: false };
  }
  return {
    signature: code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
    detail: message,
    known: false,
  };
}

/**
 * Structural guard for the known `verdict-go@v0.3.0-alpha.10` `sqlgen-empty-allow-uuid`
 * regression: an `sql.enumerate` over an entity whose every mapped column is a single
 * `uuid` storage while the operation's action has zero matching `allow` rules, so
 * `verdict.authorized_ids` expands to `SELECT NULL::text AS "value" WHERE FALSE` and the
 * join fails with PG 42883 `operator does not exist: text = uuid`.
 */
function isEmptyAllowUuidEnumerate(bundle: SemanticBundle): boolean {
  const allowActions = new Set<string>();
  for (const rule of bundle.rules.allows) {
    const actionTerm = rule.head.terms[1];
    if (!actionTerm || actionTerm.kind !== "const" || actionTerm.value.kind !== "string") {
      // A non-constant action term (variable or global) can match any action.
      return false;
    }
    allowActions.add(actionTerm.value.value);
  }
  const sqlTypesByColumn = new Map<string, string>();
  for (const table of bundle.physicalTables) {
    for (const col of table.columns)
      sqlTypesByColumn.set(`${table.tableName}.${col.name}`, col.sqlType);
  }
  for (const request of bundle.requests) {
    for (const op of request.operations) {
      if (op.kind !== "sql.enumerate") continue;
      if (allowActions.has(op.action)) continue;
      const resourceType = op.resourceType;
      if (!bundle.declarations.entities.includes(resourceType)) continue;
      const storageTypes = new Set<string>();
      for (const mapping of bundle.declarations.tables) {
        for (const col of mapping.columns) {
          if (col.termType !== resourceType) continue;
          storageTypes.add(sqlTypesByColumn.get(`${mapping.tableName}.${col.column}`) ?? "text");
        }
      }
      if (storageTypes.size === 1 && storageTypes.has("uuid")) return true;
    }
  }
  return false;
}

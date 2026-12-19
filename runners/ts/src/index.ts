import type { RequestResult, SemanticBundle } from "@useverdict/oracle";
import type { TsLevel1Backend, TsLevel2Backend } from "./capabilities.js";
import { evaluateWithPostgres1to1 } from "./postgres-1to1.js";
import type { PostgresWorkerOptions } from "./postgres-1to1.js";
import { evaluateWithPostgresMapped } from "./postgres-mapped.js";
import { evaluateWithSqliteMapped } from "./sqlite-mapped.js";
import { evaluateWithSqliteSplit } from "./sqlite-split.js";

export {
  TS_LEVEL1_SUPPORTED_CAPABILITIES,
  TS_LEVEL2_SUPPORTED_CAPABILITIES,
  isLevel1SupportedByTs,
  isBundleSupportedByTsLevel1,
  isLevel2SupportedByTs,
  isBundleSupportedByTsLevel2,
} from "./capabilities.js";
export type {
  CapabilitySupportResult,
  TsBackend,
  TsLevel1Backend,
  TsLevel2Backend,
} from "./capabilities.js";

export { evaluateWithSqliteSplit, SQLITE_SPLIT_SQL_COMPOSITION_NOTE } from "./sqlite-split.js";

export {
  DEFAULT_POSTGRES_URL,
  Postgres1to1Worker,
  evaluateWithPostgres1to1,
  resolvePostgresUrl,
  synthesizePostgres1to1Policy,
} from "./postgres-1to1.js";
export type { PostgresWorkerOptions } from "./postgres-1to1.js";

export { PostgresMappedWorker, evaluateWithPostgresMapped } from "./postgres-mapped.js";

export { evaluateWithSqliteMapped } from "./sqlite-mapped.js";

export { evaluateNegativeVd } from "./negative.js";
export type { NegativeVdRequest, NegativeVdResponse, NegativeVdResult } from "./negative.js";

/**
 * Evaluate a Level 1 (`level === "deductive"`) SemanticBundle on the selected TypeScript backend.
 */
export async function evaluateWithTsLevel1(
  bundle: SemanticBundle,
  backend: TsLevel1Backend,
  options?: PostgresWorkerOptions,
): Promise<RequestResult[]> {
  if (backend === "sqlite-split") {
    return evaluateWithSqliteSplit(bundle);
  }
  return evaluateWithPostgres1to1(bundle, options);
}

/**
 * Evaluate a Level 2 (`level === "physical-sql"`) SemanticBundle on the selected TypeScript backend.
 */
export async function evaluateWithTsLevel2(
  bundle: SemanticBundle,
  backend: TsLevel2Backend,
  options?: PostgresWorkerOptions,
): Promise<RequestResult[]> {
  if (backend === "sqlite-mapped") {
    return evaluateWithSqliteMapped(bundle);
  }
  return evaluateWithPostgresMapped(bundle, options);
}

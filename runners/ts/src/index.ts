import type { RequestResult, SemanticBundle } from "@useverdict/oracle";
import type { TsLevel1Backend } from "./capabilities.js";
import { evaluateWithPostgres1to1 } from "./postgres-1to1.js";
import type { PostgresWorkerOptions } from "./postgres-1to1.js";
import { evaluateWithSqliteSplit } from "./sqlite-split.js";

export {
  TS_LEVEL1_SUPPORTED_CAPABILITIES,
  isLevel1SupportedByTs,
  isBundleSupportedByTsLevel1,
} from "./capabilities.js";
export type { CapabilitySupportResult, TsLevel1Backend } from "./capabilities.js";

export { evaluateWithSqliteSplit, SQLITE_SPLIT_SQL_COMPOSITION_NOTE } from "./sqlite-split.js";

export {
  DEFAULT_POSTGRES_URL,
  Postgres1to1Worker,
  evaluateWithPostgres1to1,
  resolvePostgresUrl,
  synthesizePostgres1to1Policy,
} from "./postgres-1to1.js";
export type { PostgresWorkerOptions } from "./postgres-1to1.js";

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

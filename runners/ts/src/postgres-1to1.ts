import { randomBytes } from "node:crypto";
import pg from "pg";
import { createFactSources, parseAndCompileProgram } from "@useverdict/language";
import type {
  BundleOperation,
  GroundValue,
  OperationResult,
  RequestResult,
  SemanticBundle,
} from "@useverdict/oracle";
import { createPostgresBackend } from "@useverdict/postgres";
import { createNodePostgresAdapter } from "@useverdict/postgres/adapters/node-postgres";
import { column, createClient, wildcard } from "@useverdict/verdict";
import type { PostgresPhysicalType } from "@useverdict/verdict";
import { isLevel1SupportedByTs } from "./capabilities.js";
import {
  bindingsToTuples,
  buildEngineQuery,
  buildEvaluationOptions,
  canonicalizeValues,
  domainContains,
  groundValueToTerm,
  groundValueType,
  termToGroundValue,
  toVdQualifier,
} from "./convert.js";

/** Default local PostgreSQL connection string used when VERDICT_TEST_POSTGRES_URL is unset. */
export const DEFAULT_POSTGRES_URL = "postgres://postgres@127.0.0.1:5432/postgres?sslmode=disable";

/** Resolve the PostgreSQL connection string from explicit option, env var, or default. */
export function resolvePostgresUrl(explicitUrl?: string): string {
  return explicitUrl ?? process.env.VERDICT_TEST_POSTGRES_URL ?? DEFAULT_POSTGRES_URL;
}

export type PostgresWorkerOptions = {
  readonly postgresUrl?: string;
  readonly schemaPrefix?: string;
};

type Postgres1to1Client = ReturnType<
  typeof createClient<
    ReturnType<
      ReturnType<
        typeof createPostgresBackend<pg.Client | pg.PoolClient, pg.Client | pg.PoolClient>
      >["evaluator"]["createProgram"]
    >,
    ReturnType<
      typeof createPostgresBackend<pg.Client | pg.PoolClient, pg.Client | pg.PoolClient>
    >["source"],
    Parameters<
      ReturnType<
        typeof createPostgresBackend<pg.Client | pg.PoolClient, pg.Client | pg.PoolClient>
      >["evaluator"]["createProgram"]
    >[1],
    "read-only",
    "authorization"
  >
>;

/**
 * Persistent Level 1 PostgreSQL 1:1 conformance worker.
 *
 * Allocates a unique scratch schema `fuzz_ts_<pid>_<rand>` for its lifetime and drops it with
 * `DROP SCHEMA IF EXISTS ... CASCADE` on `close()`, ensuring concurrent workers never collide.
 */
export class Postgres1to1Worker {
  readonly schemaName: string;
  private readonly connectionString: string;
  private pgClient: pg.Client | undefined;
  private closed = false;

  constructor(options: PostgresWorkerOptions = {}) {
    this.connectionString = resolvePostgresUrl(options.postgresUrl);
    const prefix = options.schemaPrefix ?? "fuzz_ts";
    const suffix = randomBytes(4).toString("hex");
    this.schemaName = `${prefix}_${process.pid}_${suffix}`;
  }

  /**
   * Evaluate one Level 1 (`level === "deductive"`) SemanticBundle against canonical 1:1 NOT NULL
   * PostgreSQL tables inside this worker's scratch schema.
   *
   * Instantiates ONE `createClient` instance per bundle and executes `bundle.requests[0..m]`
   * sequentially on that same client across all 6 `BundleOperation` modes, including real
   * `client.sql.isAuthorized` (both `correlated` and `semi-join`) and `client.sql.authorizedIds`.
   */
  async evaluate(bundle: SemanticBundle): Promise<RequestResult[]> {
    if (this.closed) {
      throw new Error("Postgres1to1Worker is closed");
    }
    const support = isLevel1SupportedByTs(bundle, "postgres-1to1");
    if (!support.supported) {
      throw new Error(`Unsupported Level 1 bundle for postgres-1to1: ${support.reason}`);
    }

    const conn = await this.ensureConnected();
    const quotedSchema = quoteIdent(this.schemaName);

    await conn.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`);
    await conn.query(`CREATE SCHEMA ${quotedSchema}`);
    await conn.query(`SET search_path TO ${quotedSchema}`);

    const factPredicates = bundle.declarations.predicates.filter((p) => p.kind === "fact");
    for (const pred of factPredicates) {
      const tableName = `t_${pred.name}`;
      const colDefs = pred.argTypes.map((argType, idx) => {
        const pgType = postgresPhysicalType(argType);
        const ddlType = pgType === "text" ? 'text COLLATE "C"' : pgType;
        return `${quoteIdent(`c${idx}`)} ${ddlType} NOT NULL`;
      });
      await conn.query(
        `CREATE TABLE ${quotedSchema}.${quoteIdent(tableName)} (${colDefs.join(", ")})`,
      );
    }

    // Group ground facts by predicate and insert preserving duplicates to test duplicate invariance.
    const factsByPredicate = new Map<string, GroundValue[][]>();
    for (const fact of bundle.groundFacts) {
      let rows = factsByPredicate.get(fact.predicate);
      if (!rows) {
        rows = [];
        factsByPredicate.set(fact.predicate, rows);
      }
      rows.push(fact.terms);
    }

    for (const pred of factPredicates) {
      const rows = factsByPredicate.get(pred.name);
      if (!rows || rows.length === 0) continue;
      const tableRef = `${quotedSchema}.${quoteIdent(`t_${pred.name}`)}`;
      const cols = pred.argTypes.map((_, idx) => quoteIdent(`c${idx}`)).join(", ");
      const params: unknown[] = [];
      const rowPlaceholders: string[] = [];
      for (const tuple of rows) {
        const placeholders = tuple.map((val) => {
          params.push(encodePgParam(val));
          return `$${params.length}`;
        });
        rowPlaceholders.push(`(${placeholders.join(", ")})`);
      }
      await conn.query(
        `INSERT INTO ${tableRef} (${cols}) VALUES ${rowPlaceholders.join(", ")}`,
        params,
      );
    }

    const pgPolicyVd = synthesizePostgres1to1Policy(bundle, this.schemaName);
    const compiled = parseAndCompileProgram(pgPolicyVd, { profile: "authorization" });
    const sources = createFactSources(compiled, "postgres");

    const client = createClient({
      profile: "authorization",
      program: pgPolicyVd,
      backend: createPostgresBackend({
        adapter: createNodePostgresAdapter(),
        sources,
        useSearchPath: true,
      }),
    });

    const results: RequestResult[] = [];
    for (const request of bundle.requests) {
      const evalOpts = buildEvaluationOptions(request);
      const reqOpts = { ...evalOpts, conn };
      const opResults: { id: string; result: OperationResult }[] = [];
      for (const operation of request.operations) {
        try {
          const result = await evaluateOperation(client, conn, operation, evalOpts, reqOpts);
          opResults.push({ id: operation.id, result });
        } catch (error) {
          const code = error instanceof Error && "code" in error ? ` [${error.code}]` : "";
          throw new Error(
            `${request.id}/${operation.id} ${operation.kind}${code}: ${String(error)}`,
            { cause: error },
          );
        }
      }
      results.push({ id: request.id, operations: opResults });
    }
    return results;
  }

  /** Drop the scratch schema and close the PostgreSQL client connection. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const conn = this.pgClient;
    this.pgClient = undefined;
    if (!conn) return;
    try {
      await conn.query(`DROP SCHEMA IF EXISTS ${quoteIdent(this.schemaName)} CASCADE`);
    } finally {
      await conn.end();
    }
  }

  private async ensureConnected(): Promise<pg.Client> {
    if (!this.pgClient) {
      const client = new pg.Client({ connectionString: this.connectionString });
      await client.connect();
      this.pgClient = client;
    }
    return this.pgClient;
  }
}

/**
 * Convenience one-shot evaluator for a single Level 1 bundle on `postgres-1to1`.
 * Allocates and drops its own scratch schema.
 */
export async function evaluateWithPostgres1to1(
  bundle: SemanticBundle,
  options?: PostgresWorkerOptions,
): Promise<RequestResult[]> {
  const worker = new Postgres1to1Worker(options);
  try {
    return await worker.evaluate(bundle);
  } finally {
    await worker.close();
  }
}

/**
 * Mechanically synthesize a `@database("postgres")` policy with canonical 1:1 `NOT NULL`
 * `@table("<schema>.t_<pred>", c0: "<colType>", ...)` declarations (plus `@context` when
 * `acceptContext === true`) while keeping the rendered rules verbatim from `bundle.renderedPolicyVd`.
 */
export function synthesizePostgres1to1Policy(bundle: SemanticBundle, schemaName: string): string {
  const lines: string[] = ['@database("postgres")', ""];

  for (const globalDecl of bundle.declarations.globals) {
    lines.push(`declare $${globalDecl.name}: ${toVdQualifier(globalDecl.typeName)};`);
  }
  if (bundle.declarations.globals.length > 0) lines.push("");

  const factPredicates = bundle.declarations.predicates.filter((p) => p.kind === "fact");
  for (const pred of factPredicates) {
    const colArgs = pred.argTypes
      .map((argType, idx) => `c${idx}: "${postgresPhysicalType(argType)}"`)
      .join(", ");
    const tableRef = `${schemaName}.t_${pred.name}`;
    lines.push(`@table("${tableRef}", ${colArgs})`);
    if (pred.acceptContext) {
      lines.push("@context");
    }
    lines.push(`declare ${pred.name}(${pred.argTypes.map(toVdQualifier).join(", ")});`);
  }
  if (factPredicates.length > 0) lines.push("");

  for (const rawLine of bundle.renderedPolicyVd.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("declare ") || trimmed.startsWith("@")) continue;
    lines.push(rawLine);
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

async function evaluateOperation(
  client: Postgres1to1Client,
  conn: pg.Client,
  operation: BundleOperation,
  evalOpts: ReturnType<typeof buildEvaluationOptions>,
  reqOpts: ReturnType<typeof buildEvaluationOptions> & { conn: pg.Client },
): Promise<OperationResult> {
  switch (operation.kind) {
    case "authorize": {
      const value = await client.authorize(
        groundValueToTerm(operation.actor),
        operation.action,
        groundValueToTerm(operation.resource),
        reqOpts,
      );
      return { kind: "boolean", value };
    }

    case "enumerate": {
      const values = await client.enumerate(
        groundValueToTerm(operation.actor),
        operation.action,
        { type: toVdQualifier(operation.resourceType) },
        reqOpts,
      );
      return {
        kind: "values",
        values: canonicalizeValues([...values].map(termToGroundValue)),
      };
    }

    case "filter": {
      const candidates = operation.candidates.map(groundValueToTerm);
      const allowed = await client.filter(
        groundValueToTerm(operation.actor),
        operation.action,
        candidates,
        reqOpts,
      );
      return {
        kind: "values",
        values: allowed.map(termToGroundValue),
      };
    }

    case "sql.exists": {
      const uniqueDomain = canonicalizeValues(operation.candidateDomain);
      const byType = new Map<string, GroundValue[]>();
      for (const candidate of uniqueDomain) {
        const typeName = groundValueType(candidate);
        let group = byType.get(typeName);
        if (!group) {
          group = [];
          byType.set(typeName, group);
        }
        group.push(candidate);
      }

      const matched: GroundValue[] = [];
      for (const [typeName, group] of byType) {
        const physicalType = postgresPhysicalType(typeName);
        const valueCast = physicalType === "text" ? '::text COLLATE "C"' : `::${physicalType}`;
        const valueParams = group.map(encodePgParam);
        const valuesSql = valueParams.map((_, idx) => `($${idx + 1}${valueCast})`).join(", ");

        const fragment = client.sql.isAuthorized(
          groundValueToTerm(operation.actor),
          operation.action,
          column("c.id", toVdQualifier(typeName)),
          {
            ...evalOpts,
            physicalType,
            startParameter: valueParams.length + 1,
            correlated: operation.correlated,
          },
        );

        const queryText = `SELECT c.id FROM (VALUES ${valuesSql}) AS c(id) WHERE ${fragment.sql}`;
        const res = await conn.query(queryText, [...valueParams, ...fragment.parameters]);
        for (const row of res.rows as Record<string, unknown>[]) {
          matched.push(decodePgCell(row.id, typeName));
        }
      }
      return {
        kind: "values",
        values: canonicalizeValues(matched),
      };
    }

    case "sql.enumerate": {
      const physicalType = postgresPhysicalType(operation.resourceType);
      const fragment = client.sql.authorizedIds(
        groundValueToTerm(operation.actor),
        operation.action,
        wildcard(toVdQualifier(operation.resourceType)),
        {
          ...evalOpts,
          physicalType,
        },
      );
      const res = await conn.query(fragment.sql, [...fragment.parameters]);
      const domainForType = operation.candidateDomain.filter(
        (candidate) => groundValueType(candidate) === operation.resourceType,
      );
      const matched: GroundValue[] = [];
      for (const row of res.rows as Record<string, unknown>[]) {
        const decoded = decodePgCell(row[fragment.column], operation.resourceType);
        if (domainContains(domainForType, decoded)) {
          matched.push(decoded);
        }
      }
      return {
        kind: "values",
        values: canonicalizeValues(matched),
      };
    }

    case "prove":
      throw new Error("Unsupported proof operation");
    case "query": {
      const { query, freeVarNames } = buildEngineQuery(operation);
      const rows = await client.query(query, reqOpts);
      return {
        kind: "tuples",
        tuples: bindingsToTuples(rows, freeVarNames),
      };
    }
  }
}

function postgresPhysicalType(typeName: string): PostgresPhysicalType {
  switch (typeName) {
    case "int":
      return "bigint";
    case "bool":
    case "boolean":
      return "boolean";
    default:
      return "text";
  }
}

function encodePgParam(value: GroundValue): string | boolean {
  switch (value.kind) {
    case "identity":
      return value.id;
    case "string":
      return value.value;
    case "int":
      return value.value;
    case "bool":
      return value.value;
    case "timestamptz":
      throw new Error("@useverdict/*@0.3.0 does not support timestamptz values");
  }
}

function decodePgCell(raw: unknown, typeName: string): GroundValue {
  if (raw === null || raw === undefined) {
    throw new Error(`Unexpected null/undefined PostgreSQL cell for type "${typeName}"`);
  }
  if (typeName === "int") {
    return { kind: "int", value: String(raw) };
  }
  if (typeName === "bool" || typeName === "boolean") {
    const value = typeof raw === "boolean" ? raw : raw === "t" || raw === "true" || raw === true;
    return { kind: "bool", value };
  }
  if (typeName === "string") {
    return { kind: "string", value: String(raw) };
  }
  return { kind: "identity", entityType: typeName, id: String(raw) };
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

import { DatabaseSync } from "node:sqlite";
import { createSqliteEngine } from "@useverdict/engine";
import { NodeSqliteAdapter } from "@useverdict/engine/sqlite";
import {
  CompileError,
  LexError,
  ParseError,
  ProgramValidationError,
  createFactSources,
  parseAndCompileProgram,
  parseProgram,
} from "@useverdict/language";
import { createPostgresSqlCompiler } from "@useverdict/postgres";
import { createSqliteBackend, createSqliteSource } from "@useverdict/sqlite";
import { createNodeSqliteAdapter } from "@useverdict/sqlite/node";
import { createClient } from "@useverdict/verdict";
import { createSqlGenerator } from "@useverdict/verdict/sqlgen";

/** Request payload for `--negative-stdio` malformed-`.vd` validation. */
export type NegativeVdRequest = {
  readonly id: string;
  readonly policyVd: string;
  readonly inlineSql?: string;
};

/** Result of validating one malformed or mutated `.vd` policy string. */
export type NegativeVdResult = {
  readonly rejected: boolean;
  readonly errorName?: string;
  readonly errorMessage?: string;
};

/** NDJSON response envelope emitted by `--negative-stdio`. */
export type NegativeVdResponse =
  | {
      readonly id: string;
      readonly ok: true;
      readonly rejected: boolean;
      readonly errorName?: string;
      readonly errorMessage?: string;
    }
  | {
      readonly id: string;
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

/**
 * Exercise `@useverdict/language` parsing/compilation and `@useverdict/verdict` client assembly
 * on a potentially malformed `.vd` program, returning `{ rejected: true }` whenever a structured
 * validation diagnostic is thrown and `{ rejected: false }` if the program compiles cleanly.
 */
export function evaluateNegativeVd(policyVd: string, inlineSql?: string): NegativeVdResult {
  try {
    const parsed = parseProgram(policyVd);
    if (!parsed.ok) {
      throw parsed.error;
    }

    const compiled = parseAndCompileProgram(policyVd, { profile: "authorization" });
    if (compiled.database === "postgres") {
      const sources = createFactSources(compiled, "postgres");
      createClient({
        profile: "authorization",
        program: policyVd,
        backend: createPostgresSqlCompiler({ sources }),
      });
    } else if (compiled.database === "sqlite") {
      const sources = createFactSources(compiled, "sqlite");
      const database = new DatabaseSync(":memory:");
      try {
        const adapter = createNodeSqliteAdapter(database);
        const source = createSqliteSource({ adapter, sources });
        createClient({
          profile: "authorization",
          program: policyVd,
          backend: createSqliteBackend(source),
        });
      } finally {
        database.close();
      }
    } else {
      const adapter = new NodeSqliteAdapter(":memory:");
      try {
        const engine = createSqliteEngine({ adapter, layout: "split" });
        createClient({
          profile: "authorization",
          program: policyVd,
          backend: engine.backend,
        });
      } finally {
        adapter.close();
      }
    }

    if (inlineSql !== undefined) {
      createSqlGenerator({ policy: policyVd, useSearchPath: true }).inlineSql(
        "fuzz.sql",
        inlineSql,
      );
    }
    return { rejected: false };
  } catch (error) {
    if (isValidationDiagnostic(error)) {
      return {
        rejected: true,
        errorName: error.name,
        errorMessage: error.message,
      };
    }
    throw error;
  }
}

/** Recognize input diagnostics exposed by the SDK; internal exceptions must escape. */
function isValidationDiagnostic(error: unknown): error is Error {
  if (
    error instanceof LexError ||
    error instanceof ParseError ||
    error instanceof CompileError ||
    error instanceof ProgramValidationError
  )
    return true;
  if (!(error instanceof Error)) return false;
  // The released SQL template API wraps its plain input errors with source locations.
  if (error.name !== "Error" || !/^fuzz\.sql:\d+:\d+: /.test(error.message)) return false;
  const cause = error.cause;
  if (!(cause instanceof Error) || cause.name !== "Error") return false;
  return /^(?:unknown Verdict SQL function |verdict\.\w+ requires |missing closing parenthesis$|(?:actor|resource): unknown concrete policy type |undeclared runtime binding |action must be a single-quoted string literal$)/.test(
    cause.message,
  );
}

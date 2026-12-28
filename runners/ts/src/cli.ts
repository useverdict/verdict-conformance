#!/usr/bin/env node
import { createInterface } from "node:readline";
import type { WorkerRequest } from "@useverdict/oracle";
import type { TargetWorkerResponse } from "@useverdict/conformance";
import { isLevel1SupportedByTs, isLevel2SupportedByTs } from "./capabilities.js";
import type { TsBackend } from "./capabilities.js";
import { evaluateNegativeVd } from "./negative.js";
import type { NegativeVdRequest, NegativeVdResponse } from "./negative.js";
import { Postgres1to1Worker } from "./postgres-1to1.js";
import { PostgresMappedWorker } from "./postgres-mapped.js";
import { evaluateWithSqliteMapped } from "./sqlite-mapped.js";
import { evaluateWithSqliteSplit } from "./sqlite-split.js";

const VALID_BACKENDS: ReadonlySet<string> = new Set<TsBackend>([
  "sqlite-split",
  "postgres-1to1",
  "postgres-mapped",
  "sqlite-mapped",
]);

type CliConfig = {
  readonly stdio: boolean;
  readonly negativeStdio: boolean;
  readonly backend?: TsBackend;
  readonly postgresUrl?: string;
};

function parseBackend(value: string | undefined): TsBackend {
  if (!value || !VALID_BACKENDS.has(value)) {
    throw new Error(
      `Invalid --backend "${value ?? ""}" (expected sqlite-split, postgres-1to1, postgres-mapped, or sqlite-mapped)`,
    );
  }
  return value as TsBackend;
}

function parseArgs(argv: readonly string[]): CliConfig {
  let stdio = false;
  let negativeStdio = false;
  let backend: TsBackend | undefined;
  let postgresUrl: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--stdio") {
      stdio = true;
    } else if (arg === "--negative-stdio") {
      negativeStdio = true;
    } else if (arg === "--backend") {
      backend = parseBackend(argv[++i]);
    } else if (arg.startsWith("--backend=")) {
      backend = parseBackend(arg.slice("--backend=".length));
    } else if (arg === "--postgres-url") {
      postgresUrl = argv[++i];
    } else if (arg.startsWith("--postgres-url=")) {
      postgresUrl = arg.slice("--postgres-url=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { stdio, negativeStdio, backend, postgresUrl };
}

async function runNegativeStdioLoop(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let id = "";
    let response: NegativeVdResponse;
    try {
      const request = JSON.parse(line) as NegativeVdRequest;
      if (typeof request?.id !== "string" || typeof request.policyVd !== "string") {
        throw new Error("Invalid negative request: expected { id, policyVd }");
      }
      id = request.id;
      const result = evaluateNegativeVd(request.policyVd, request.inlineSql);
      response = {
        id,
        ok: true,
        rejected: result.rejected,
        ...(result.errorName !== undefined ? { errorName: result.errorName } : {}),
        ...(result.errorMessage !== undefined ? { errorMessage: result.errorMessage } : {}),
      };
    } catch (error) {
      response = {
        id,
        ok: false,
        error: {
          code: id ? "EVALUATION_ERROR" : "INVALID_REQUEST",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

async function main(): Promise<void> {
  let config: CliConfig;
  try {
    config = parseArgs(process.argv.slice(2));
    if (config.negativeStdio && config.stdio) {
      throw new Error("Cannot combine --stdio and --negative-stdio");
    }
    if (!config.negativeStdio && (!config.stdio || !config.backend)) {
      throw new Error("Missing required --stdio/--backend or --negative-stdio option");
    }
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\nUsage:\n  verdict-conformance-ts-worker --stdio --backend <sqlite-split|postgres-1to1|postgres-mapped|sqlite-mapped> [--postgres-url <url>]\n  verdict-conformance-ts-worker --negative-stdio\n`,
    );
    process.exitCode = 1;
    return;
  }

  if (config.negativeStdio) {
    await runNegativeStdioLoop();
    return;
  }

  const backend = config.backend!;
  const pg1to1Worker =
    backend === "postgres-1to1"
      ? new Postgres1to1Worker({ postgresUrl: config.postgresUrl })
      : undefined;
  const pgMappedWorker =
    backend === "postgres-mapped"
      ? new PostgresMappedWorker({ postgresUrl: config.postgresUrl })
      : undefined;

  const cleanup = async () => {
    if (pg1to1Worker) {
      await pg1to1Worker.close();
    }
    if (pgMappedWorker) {
      await pgMappedWorker.close();
    }
  };

  let shuttingDown = false;
  const handleSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void cleanup()
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  try {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      let id = "";
      let response: TargetWorkerResponse;
      try {
        const request = JSON.parse(line) as WorkerRequest;
        if (typeof request?.id !== "string" || !request.bundle) {
          throw new Error("Invalid worker request: expected { id, bundle }");
        }
        id = request.id;
        const support =
          backend === "sqlite-split" || backend === "postgres-1to1"
            ? isLevel1SupportedByTs(request.bundle, backend)
            : isLevel2SupportedByTs(request.bundle, backend);
        if (!support.supported) {
          response = {
            id,
            ok: false,
            error: {
              code: "UNSUPPORTED_BUNDLE",
              message: support.reason ?? "Unsupported bundle",
            },
          };
        } else {
          const bundle = {
            ...request.bundle,
            requests: request.bundle.requests.map((r) => ({
              ...r,
              operations: r.operations.filter((op) => op.kind !== "prove"),
            })),
          };
          const requests =
            backend === "sqlite-split"
              ? evaluateWithSqliteSplit(bundle)
              : backend === "postgres-1to1"
                ? await pg1to1Worker!.evaluate(bundle)
                : backend === "sqlite-mapped"
                  ? evaluateWithSqliteMapped(bundle)
                  : await pgMappedWorker!.evaluate(bundle);
          response = {
            id,
            ok: true,
            requests: requests.map((r, i) => ({
              id: r.id,
              operations: request.bundle.requests[i]!.operations.map((op) =>
                op.kind === "prove"
                  ? {
                      id: op.id,
                      result: { kind: "unsupported" as const, reason: "prove-unsupported" },
                    }
                  : r.operations.find((item) => item.id === op.id)!,
              ),
            })),
          };
        }
      } catch (error) {
        response = {
          id,
          ok: false,
          error: {
            code: id ? "EVALUATION_ERROR" : "INVALID_REQUEST",
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  } finally {
    await cleanup();
  }
}

await main();

#!/usr/bin/env node
import { createInterface } from "node:readline";
import type { WorkerRequest, WorkerResponse } from "@useverdict/oracle";
import { isLevel1SupportedByTs } from "./capabilities.js";
import type { TsLevel1Backend } from "./capabilities.js";
import { Postgres1to1Worker } from "./postgres-1to1.js";
import { evaluateWithSqliteSplit } from "./sqlite-split.js";

type CliConfig = {
  readonly stdio: boolean;
  readonly backend?: TsLevel1Backend;
  readonly postgresUrl?: string;
};

function parseArgs(argv: readonly string[]): CliConfig {
  let stdio = false;
  let backend: TsLevel1Backend | undefined;
  let postgresUrl: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--stdio") {
      stdio = true;
    } else if (arg === "--backend") {
      const value = argv[++i];
      if (value !== "sqlite-split" && value !== "postgres-1to1") {
        throw new Error(
          `Invalid --backend "${value ?? ""}" (expected sqlite-split or postgres-1to1)`,
        );
      }
      backend = value;
    } else if (arg.startsWith("--backend=")) {
      const value = arg.slice("--backend=".length);
      if (value !== "sqlite-split" && value !== "postgres-1to1") {
        throw new Error(`Invalid --backend "${value}" (expected sqlite-split or postgres-1to1)`);
      }
      backend = value;
    } else if (arg === "--postgres-url") {
      postgresUrl = argv[++i];
    } else if (arg.startsWith("--postgres-url=")) {
      postgresUrl = arg.slice("--postgres-url=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { stdio, backend, postgresUrl };
}

async function main(): Promise<void> {
  let config: CliConfig;
  try {
    config = parseArgs(process.argv.slice(2));
    if (!config.stdio || !config.backend) {
      throw new Error("Missing required --stdio or --backend option");
    }
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\nUsage: verdict-conformance-ts-worker --stdio --backend <sqlite-split|postgres-1to1> [--postgres-url <url>]\n`,
    );
    process.exitCode = 1;
    return;
  }

  const pgWorker =
    config.backend === "postgres-1to1"
      ? new Postgres1to1Worker({ postgresUrl: config.postgresUrl })
      : undefined;

  const cleanup = async () => {
    if (pgWorker) {
      await pgWorker.close();
    }
  };

  let shuttingDown = false;
  const handleSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void cleanup().finally(() => process.exit(0));
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  try {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      let id = "";
      let response: WorkerResponse;
      try {
        const request = JSON.parse(line) as WorkerRequest;
        if (typeof request?.id !== "string" || !request.bundle) {
          throw new Error("Invalid worker request: expected { id, bundle }");
        }
        id = request.id;
        const support = isLevel1SupportedByTs(request.bundle, config.backend);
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
          const requests =
            config.backend === "sqlite-split"
              ? evaluateWithSqliteSplit(request.bundle)
              : await pgWorker!.evaluate(request.bundle);
          response = { id, ok: true, requests };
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

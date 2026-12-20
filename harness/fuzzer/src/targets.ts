import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SemanticBundle, WorkerResponse } from "@useverdict/oracle";
import type { TargetRequestResult, WorkerResponseFor } from "./coordinator.js";
import { LeanSpecWorker, WorkerFailure } from "./coordinator.js";

export const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const goBinary = resolve(workspaceRoot, "runners/go/bin/verdict-go-worker");
export const tsCli = resolve(workspaceRoot, "runners/ts/dist/cli.js");

export type SdkTarget = "go-dynamic" | "sqlite-split" | "postgres-1to1";

/** Level 2 SDK subprocess targets: `verdict-go` adapters, `sqlgen.InlineSQL`, and TS mapped backends. */
export type Level2SdkTarget =
  | "go-pgx"
  | "go-stdsql"
  | "go-sqlgen-inline"
  | "postgres-mapped"
  | "sqlite-mapped";

export type SdkFilter = "all" | "go" | "ts";

/** Select Level 1 workers for the requested SDK. */
export function selectLevel1Targets(sdk: SdkFilter = "all"): SdkTarget[] {
  const go: SdkTarget[] = ["go-dynamic"];
  const ts: SdkTarget[] = ["sqlite-split", "postgres-1to1"];
  return sdk === "go" ? go : sdk === "ts" ? ts : [...go, ...ts];
}

/** Select Level 2 workers for the requested SDK. */
export function selectLevel2Targets(sdk: SdkFilter = "all"): Level2SdkTarget[] {
  const go: Level2SdkTarget[] = ["go-pgx", "go-stdsql", "go-sqlgen-inline"];
  const ts: Level2SdkTarget[] = ["postgres-mapped", "sqlite-mapped"];
  return sdk === "go" ? go : sdk === "ts" ? ts : [...go, ...ts];
}

/** Each worker owns its PostgreSQL connection and scratch schema for the campaign. */
export function createTarget(target: SdkTarget): LeanSpecWorker {
  return target === "go-dynamic"
    ? new LeanSpecWorker(goBinary, ["--stdio"], target)
    : new LeanSpecWorker(process.execPath, [tsCli, "--stdio", "--backend", target], target);
}

/** Spawn one persistent Level 2 SDK worker (Go adapters, sqlgen inline, or TS mapped backend). */
export function createLevel2Target(target: Level2SdkTarget): LeanSpecWorker<TargetRequestResult> {
  switch (target) {
    case "go-pgx":
      return new LeanSpecWorker<TargetRequestResult>(
        goBinary,
        ["--stdio", "--adapter", "pgx"],
        target,
      );
    case "go-stdsql":
      return new LeanSpecWorker<TargetRequestResult>(
        goBinary,
        ["--stdio", "--adapter", "stdsql"],
        target,
      );
    case "go-sqlgen-inline":
      return new LeanSpecWorker<TargetRequestResult>(
        goBinary,
        ["--stdio", "--adapter", "pgx", "--sqlgen-inline"],
        target,
      );
    case "postgres-mapped":
      return new LeanSpecWorker<TargetRequestResult>(
        process.execPath,
        [tsCli, "--stdio", "--backend", "postgres-mapped"],
        target,
      );
    case "sqlite-mapped":
      return new LeanSpecWorker<TargetRequestResult>(
        process.execPath,
        [tsCli, "--stdio", "--backend", "sqlite-mapped"],
        target,
      );
  }
}

/** Preserve worker error codes so capability and execution failures are distinguishable. */
export async function evaluateTarget<R extends TargetRequestResult>(
  worker: LeanSpecWorker<R>,
  bundle: SemanticBundle,
): Promise<WorkerResponseFor<R>> {
  try {
    return { id: bundle.seed, ok: true, requests: await worker.evaluate(bundle) };
  } catch (error) {
    if (!(error instanceof WorkerFailure)) throw error;
    return { id: bundle.seed, ok: false, error: { code: error.code, message: error.message } };
  }
}

export type AotResult = { mode: "specialized" | "shared"; responses: WorkerResponse[] };

/** Compile a batch of policies once in each AOT mode and execute their sequential requests. */
export async function evaluateAotBatch(
  bundles: SemanticBundle[],
  driver: "pgx" | "stdsql" = "pgx",
): Promise<AotResult[]> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(goBinary, ["--aot-batch", "--aot-mode", "both", "--aot-driver", driver], {
      cwd: resolve(workspaceRoot, "runners/go"),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`AOT batch exited ${code}: ${stderr}`));
      try {
        const results = JSON.parse(stdout) as AotResult[];
        if (
          results.length !== 2 ||
          !results.some((r) => r.mode === "specialized") ||
          !results.some((r) => r.mode === "shared")
        )
          throw new Error("Missing AOT mode");
        for (const result of results) {
          if (
            result.responses.length !== bundles.length ||
            result.responses.some((r, i) => r.id !== bundles[i]!.seed)
          )
            throw new Error(`Invalid AOT responses for ${result.mode}`);
        }
        resolvePromise(results);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(
      bundles.map((bundle) => JSON.stringify({ id: bundle.seed, bundle })).join("\n") + "\n",
    );
  });
}

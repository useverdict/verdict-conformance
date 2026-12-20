import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BundleWorker as LeanSpecWorker,
  evaluateAotBatch as runAotBatch,
} from "@useverdict/conformance";
import type { TargetRequestResult } from "@useverdict/conformance";
import type { SemanticBundle } from "@useverdict/oracle";
export { evaluateTarget } from "@useverdict/conformance";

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
      return new LeanSpecWorker(goBinary, ["--stdio", "--adapter", "pgx"], target);
    case "go-stdsql":
      return new LeanSpecWorker(goBinary, ["--stdio", "--adapter", "stdsql"], target);
    case "go-sqlgen-inline":
      return new LeanSpecWorker(
        goBinary,
        ["--stdio", "--adapter", "pgx", "--sqlgen-inline"],
        target,
      );
    case "postgres-mapped":
      return new LeanSpecWorker(
        process.execPath,
        [tsCli, "--stdio", "--backend", "postgres-mapped"],
        target,
      );
    case "sqlite-mapped":
      return new LeanSpecWorker(
        process.execPath,
        [tsCli, "--stdio", "--backend", "sqlite-mapped"],
        target,
      );
  }
}

export function evaluateAotBatch(bundles: SemanticBundle[], driver: "pgx" | "stdsql" = "pgx") {
  return runAotBatch(bundles, {
    name: driver,
    executable: goBinary,
    args: ["--aot-batch", "--aot-mode", "both", "--aot-driver", driver],
    cwd: resolve(workspaceRoot, "runners/go"),
  });
}

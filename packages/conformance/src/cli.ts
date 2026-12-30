#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runLevel1Campaign, runLevel2Campaign, runScenarios } from "./campaign.js";
import { runFanout } from "./fanout.js";
import { runNegativeCampaign } from "./negative.js";
import { runReproducers } from "./reproducers.js";
import type { WorkerCommand } from "./worker.js";

const help = `Usage: verdict-conformance <level1|level2|negative|reproducers|scenarios|fanout> [flags]
  level1, level2: --worker [name=]cmd (repeatable), --aot-worker [name=]cmd (repeatable)
    --seeds N --aot-seeds N --seed-prefix STR --workers N --batch-size N --strict --out-dir DIR --json
  level1, level2: --include-prove
  level1, level2, scenarios: --quality-gates [--max-union-branches N] [--max-repeated-table-refs N] [--max-sql-bytes N]
  fanout: --worker [name=]cmd --rows N --max-actual-rows N --json
  level1, level2, scenarios: --dialect pg|sqlite
  level1, level2, scenarios: --baseline PATH [--replay-baseline] --manifest PATH --require-telemetry
  negative: --worker [name=]cmd --seeds N --seed-prefix STR --timeout-ms N --strict --out-dir DIR --json
  reproducers: --suite go|ts --worker cmd --negative-worker cmd
`;

/** Execute a caller-provided shell command with its arguments and optional environment. */
function commands(values: string[] = [], prefix = "worker"): WorkerCommand[] {
  const result = values.map((value, i) => {
    const named = /^([a-z][a-z0-9._-]*)=(.+)$/s.exec(value);
    const name = named?.[1] ?? prefix + "-" + (i + 1);
    return { name, executable: "/bin/sh", args: ["-c", named?.[2] ?? value] };
  });
  if (new Set(result.map((c) => c.name)).size !== result.length)
    throw new Error("Duplicate worker name");
  return result;
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (!mode || mode === "--help" || mode === "-h" || args.includes("--help")) {
    console.log(help);
    return;
  }
  const { values } = parseArgs({
    args,
    options: {
      "include-prove": { type: "boolean" },
      "quality-gates": { type: "boolean" },
      "max-union-branches": { type: "string" },
      "max-repeated-table-refs": { type: "string" },
      "max-sql-bytes": { type: "string" },
      rows: { type: "string" },
      "max-actual-rows": { type: "string" },
      baseline: { type: "string" },
      "replay-baseline": { type: "boolean" },
      manifest: { type: "string" },
      "require-telemetry": { type: "boolean" },
      worker: { type: "string", multiple: true },
      "aot-worker": { type: "string", multiple: true },
      "negative-worker": { type: "string", multiple: true },
      suite: { type: "string" },
      dialect: { type: "string" },
      seeds: { type: "string" },
      "aot-seeds": { type: "string" },
      "seed-prefix": { type: "string" },
      workers: { type: "string" },
      "batch-size": { type: "string" },
      "timeout-ms": { type: "string" },
      strict: { type: "boolean" },
      "out-dir": { type: "string" },
      json: { type: "boolean" },
    },
  });
  const number = (value: string | undefined) => (value === undefined ? undefined : Number(value));
  const workers = commands(values.worker);
  const common = {
    workers,
    seeds: number(values.seeds),
    seedPrefix: values["seed-prefix"],
    strict: values.strict,
    outDir: values["out-dir"],
  };
  if (values.dialect !== undefined && values.dialect !== "pg" && values.dialect !== "sqlite")
    throw new Error("Invalid dialect");
  const campaign = {
    dialect: values.dialect === "sqlite" ? ("sqlite" as const) : ("pg" as const),
    ...common,
    includeProve: values["include-prove"],
    qualityGates: values["quality-gates"],
    maxUnionBranches: number(values["max-union-branches"]),
    maxRepeatedTableRefs: number(values["max-repeated-table-refs"]),
    maxSqlBytes: number(values["max-sql-bytes"]),
    baseline: values.baseline,
    replayBaseline: values["replay-baseline"],
    manifest: values.manifest,
    requireTelemetry: values["require-telemetry"],
    aotWorkers: commands(values["aot-worker"], "aot"),
    aotSeeds: number(values["aot-seeds"]),
    concurrency: number(values.workers),
    batchSize: number(values["batch-size"]),
  };
  if (campaign.includeProve && !["level1", "level2"].includes(mode))
    throw new Error("--include-prove requires level1 or level2");
  if (mode !== "fanout" && (values.rows !== undefined || values["max-actual-rows"] !== undefined))
    throw new Error("Row options require fanout");
  if (
    !campaign.qualityGates &&
    [campaign.maxUnionBranches, campaign.maxRepeatedTableRefs, campaign.maxSqlBytes].some(
      (n) => n !== undefined,
    )
  )
    throw new Error("SQL limits require --quality-gates");
  if (campaign.replayBaseline && !campaign.baseline)
    throw new Error("--replay-baseline requires --baseline");
  if (
    !["level1", "level2", "scenarios"].includes(mode) &&
    (campaign.qualityGates || campaign.baseline || campaign.manifest || campaign.requireTelemetry)
  )
    throw new Error("Unsupported gate options");
  let summary;
  switch (mode) {
    case "fanout":
      if (campaign.dialect !== "pg") throw new Error("fanout requires PostgreSQL");
      summary = await runFanout({
        workers,
        rows: number(values.rows),
        maxActualRows: number(values["max-actual-rows"]),
      });
      break;
    case "level1":
      summary = await runLevel1Campaign(campaign);
      break;
    case "scenarios":
    case "level2":
      summary = await (mode === "scenarios" ? runScenarios : runLevel2Campaign)(campaign);
      break;
    case "negative":
      if (!workers.length) throw new Error("At least one worker is required");
      summary = await runNegativeCampaign({ ...common, timeoutMs: number(values["timeout-ms"]) });
      break;
    case "reproducers":
      if (values.suite !== undefined && values.suite !== "go" && values.suite !== "ts")
        throw new Error("--suite must be go or ts");
      if (values.suite === "ts" && values["negative-worker"]?.length)
        throw new Error("The TS suite has no negative fixture");
      const suites: readonly ("go" | "ts")[] =
        values.suite === "go" || values.suite === "ts" ? [values.suite] : (["go", "ts"] as const);
      const results = await Promise.all(
        suites.map((suite) =>
          runReproducers({
            suite,
            workers,
            negativeWorkers: commands(values["negative-worker"]),
          }),
        ),
      );
      summary = {
        completed: results.reduce((sum, result) => sum + result.completed, 0),
        fatal: false,
      };
      break;
    default:
      throw new Error("Unknown command: " + mode);
  }
  console.log(JSON.stringify(summary, null, values.json ? 0 : 2));
  process.exitCode = summary.fatal ? 1 : 0;
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

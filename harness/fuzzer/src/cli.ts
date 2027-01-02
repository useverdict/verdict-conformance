#!/usr/bin/env node
import type { SdkFilter } from "./targets.js";
import { runLevel1Campaign } from "./level1.js";
import { runLevel2Campaign } from "./level2.js";
import type { Level2CampaignSummary } from "./level2.js";
import { runNegativeCampaign } from "./negative.js";
import { runTriadCampaign } from "./coordinator.js";

type CliConfig = {
  baseline?: string;
  replayBaseline?: boolean;
  manifest?: string;
  sdk: SdkFilter;
  seeds: number;
  level: "both" | "deductive" | "physical-sql";
  workers?: number;
  batchSize?: number;
  /** Explicit `--seed-prefix`; each mode resolves its own default when omitted. */
  seedPrefix?: string;
  json: boolean;
  multiEngine: boolean;
  level2: boolean;
  negative: boolean;
  strict: boolean;
  aotSeeds?: number;
  pgSeeds?: number;
  sqliteSeeds?: number;
  timeoutMs?: number;
};

function parseArgs(argv: string[]): CliConfig {
  let baseline: string | undefined;
  let replayBaseline = false;
  let manifest: string | undefined;
  let sdk: SdkFilter = "all";
  let seeds = 200;
  let level: "both" | "deductive" | "physical-sql" = "both";
  let workers: number | undefined;
  let batchSize: number | undefined;
  let seedPrefix: string | undefined;
  let json = false;
  let multiEngine = false;
  let level2 = false;
  let negative = false;
  let strict = false;
  let aotSeeds: number | undefined;
  let pgSeeds: number | undefined;
  let sqliteSeeds: number | undefined;
  let timeoutMs: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (i === 0 && arg === "--") continue;
    if (arg === "--manifest" && argv[i + 1]) manifest = argv[++i];
    else if (arg === "--baseline" && argv[i + 1]) baseline = argv[++i];
    else if (arg === "--replay-baseline") replayBaseline = true;
    else if (arg === "--sdk") {
      const next = argv[++i];
      if (next !== "all" && next !== "go" && next !== "ts")
        throw new Error(`Invalid --sdk value: ${next}`);
      sdk = next;
    } else if (arg === "--seeds" && argv[i + 1]) {
      seeds = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--level" && argv[i + 1]) {
      const next = argv[++i]!;
      if (next !== "both" && next !== "deductive" && next !== "physical-sql") {
        throw new Error(`Invalid --level value: ${next}`);
      }
      level = next;
    } else if (arg === "--workers" && argv[i + 1]) {
      workers = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--batch-size" && argv[i + 1]) {
      batchSize = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--seed-prefix" && argv[i + 1]) {
      seedPrefix = argv[++i]!;
    } else if (arg === "--multi-engine") {
      multiEngine = true;
    } else if (arg === "--level2") {
      level2 = true;
    } else if (arg === "--negative") {
      negative = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--aot-seeds" && argv[i + 1]) {
      aotSeeds = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--pg-seeds" && argv[i + 1]) {
      pgSeeds = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--sqlite-seeds" && argv[i + 1]) {
      sqliteSeeds = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: verdict-conformance-fuzzer [--sdk all|go|ts] [--seeds N] [--level both|deductive|physical-sql] [--workers N] [--batch-size N] [--seed-prefix STR] [--json] [--multi-engine] [--level2 [--pg-seeds N] [--sqlite-seeds N] [--aot-seeds N]] [--negative [--seeds N] [--timeout-ms N]] [--baseline PATH [--replay-baseline]] [--manifest PATH] [--strict]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (replayBaseline && !baseline) throw new Error("--replay-baseline requires --baseline");
  if (!Number.isInteger(seeds) || seeds < 1) {
    throw new Error(`--seeds must be a positive integer, got ${seeds}`);
  }

  return {
    sdk,
    baseline,
    replayBaseline,
    manifest,
    seeds,
    level,
    workers,
    batchSize,
    seedPrefix,
    json,
    multiEngine,
    level2,
    negative,
    strict,
    aotSeeds,
    pgSeeds,
    sqliteSeeds,
    timeoutMs,
  };
}

function printScorecard(summary: Level2CampaignSummary): void {
  const rows = Object.entries(summary.scores);
  const width = Math.max(...rows.map(([engine]) => engine.length));
  for (const [engine, score] of rows) {
    const signatures = Object.entries(score.signatures)
      .map(([signature, count]) => `${signature}: ${count}`)
      .join(", ");
    const skips = Object.entries(score.skipReasons)
      .map(([reason, count]) => `${reason} (${count})`)
      .join(", ");
    console.log(
      `${engine.padEnd(width)}  passed=${score.passed} failed=${score.failed} skipped=${score.skipped} (${(score.elapsedMs / 1000).toFixed(1)}s)` +
        (engine === "go-sqlgen-inline"
          ? `\n${" ".repeat(width)}  partial=${score.partial} verified inline operations=${score.verifiedInlineOperations} unsupported operations=${score.unsupportedOperations}`
          : "") +
        (score.unsupportedOperations
          ? `\n${" ".repeat(width)}  unsupported reasons: ${Object.entries(score.unsupportedReasons)
              .map(([reason, count]) => `${reason} (${count})`)
              .join(", ")}`
          : "") +
        (signatures ? `\n${" ".repeat(width)}  signatures: ${signatures}` : "") +
        (skips ? `\n${" ".repeat(width)}  skips: ${skips}` : ""),
    );
  }
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  if ((config.baseline || config.manifest) && !config.level2 && !config.multiEngine)
    throw new Error("Invalid baseline mode");
  if (config.negative) {
    const summary = await runNegativeCampaign({
      sdk: config.sdk,

      seeds: config.seeds,
      seedPrefix: config.seedPrefix ?? "neg",
      timeoutMs: config.timeoutMs,
      strict: config.strict,
    });

    if (config.json) {
      if ("issues" in summary) console.error(summary.issues);
      console.log(JSON.stringify(summary, null, 2));
    } else {
      for (const [engine, score] of Object.entries(summary.scores)) {
        const signatures = Object.entries(score.signatures)
          .map(([signature, count]) => `${signature}: ${count}`)
          .join(", ");
        console.log(
          `${engine}: ${score.passed} passed, ${score.failed} failed (${(summary.elapsedMs / 1000).toFixed(1)}s)` +
            (signatures ? ` — ${signatures}` : ""),
        );
      }
    }
    process.exitCode = summary.fatal ? 1 : 0;
    return;
  }
  if (config.level2) {
    const summary = await runLevel2Campaign({
      sdk: config.sdk,
      baseline: config.baseline,
      replayBaseline: config.replayBaseline,
      manifest: config.manifest,
      pgSeeds: config.pgSeeds,
      sqliteSeeds: config.sqliteSeeds,
      aotSeeds: config.aotSeeds,
      workers: config.workers,
      batchSize: config.batchSize,
      seedPrefix: config.seedPrefix ?? "level2",
      strict: config.strict,
    });
    if ("issues" in summary) console.error(summary.issues);
    if (config.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(
        `Level 2 complete: ${summary.pgRequested} PG + ${summary.sqliteRequested} SQLite + ${summary.aotRequested} AOT seeds, ${summary.completed} executed in ${(summary.elapsedMs / 1000).toFixed(1)}s.`,
      );
      printScorecard(summary);
    }
    process.exitCode = summary.fatal ? 1 : 0;
    return;
  }
  if (config.multiEngine) {
    const summary = await runLevel1Campaign({
      sdk: config.sdk,
      baseline: config.baseline,
      replayBaseline: config.replayBaseline,
      manifest: config.manifest,
      seeds: config.seeds,
      workers: config.workers,
      batchSize: config.batchSize,
      seedPrefix: config.seedPrefix ?? "level1",
      strict: config.strict,
      aotSeeds: config.aotSeeds,
    });
    console.log(JSON.stringify(summary, null, 2));
    process.exitCode = summary.fatal ? 1 : 0;
    return;
  }
  let lastLogged = 0;

  const summary = await runTriadCampaign({
    level1Count:
      config.level === "deductive"
        ? config.seeds
        : config.level === "physical-sql"
          ? 0
          : Math.ceil(config.seeds / 2),
    level2Count:
      config.level === "physical-sql"
        ? config.seeds
        : config.level === "deductive"
          ? 0
          : Math.floor(config.seeds / 2),
    workers: config.workers,
    batchSize: config.batchSize,
    seedPrefix: config.seedPrefix ?? "triad",
    onProgress: config.json
      ? undefined
      : ({ completed, total, elapsedMs }) => {
          if (
            completed === total ||
            completed - lastLogged >= Math.max(500, Math.floor(total / 10))
          ) {
            lastLogged = completed;
            const rate = elapsedMs > 0 ? Math.round((completed * 1000) / elapsedMs) : completed;
            console.log(
              `[triad] ${completed}/${total} seeds verified (${(elapsedMs / 1000).toFixed(2)}s, ${rate} seeds/s)`,
            );
          }
        },
  });

  if (config.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    const rate =
      summary.elapsedMs > 0
        ? Math.round((summary.totalSeeds * 1000) / summary.elapsedMs)
        : summary.totalSeeds;
    console.log(
      `Oracle Triad complete: ${summary.level1Seeds} Level 1 + ${summary.level2Seeds} Level 2 = ${summary.totalSeeds} seeds in ${(summary.elapsedMs / 1000).toFixed(2)}s (${rate} seeds/s), ${summary.discrepancies.length} discrepancies.`,
    );
  }

  if (summary.discrepancies.length > 0) {
    for (const d of summary.discrepancies) {
      console.error(`DISCREPANCY [${d.level} seed=${d.seed}]: ${d.summary}`);
      if (d.minimizedBundle) {
        console.error("Minimized bundle:", JSON.stringify(d.minimizedBundle, null, 2));
      }
    }
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

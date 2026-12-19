#!/usr/bin/env node
import { runLevel1Campaign } from "./level1.js";
import { runTriadCampaign } from "./coordinator.js";

function parseArgs(argv: string[]) {
  let seeds = 200;
  let level: "both" | "deductive" | "physical-sql" = "both";
  let workers: number | undefined;
  let batchSize: number | undefined;
  let seedPrefix = "triad";
  let json = false;
  let multiEngine = false;
  let strict = false;
  let aotSeeds: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--seeds" && argv[i + 1]) {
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
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--aot-seeds" && argv[i + 1]) {
      aotSeeds = Number(argv[++i]);
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: verdict-conformance-fuzzer [--seeds N] [--level both|deductive|physical-sql] [--workers N] [--batch-size N] [--seed-prefix STR] [--json] [--multi-engine] [--aot-seeds N] [--strict]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(seeds) || seeds < 1) {
    throw new Error(`--seeds must be a positive integer, got ${seeds}`);
  }

  const level1Count =
    level === "deductive" ? seeds : level === "physical-sql" ? 0 : Math.ceil(seeds / 2);
  const level2Count =
    level === "physical-sql" ? seeds : level === "deductive" ? 0 : Math.floor(seeds / 2);

  return {
    level1Count,
    level2Count,
    workers,
    batchSize,
    seedPrefix,
    json,
    multiEngine,
    strict,
    aotSeeds,
    seeds,
  };
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  if (config.multiEngine) {
    const summary = await runLevel1Campaign({
      seeds: config.seeds,
      workers: config.workers,
      batchSize: config.batchSize,
      seedPrefix: config.seedPrefix === "triad" ? "level1" : config.seedPrefix,
      strict: config.strict,
      aotSeeds: config.aotSeeds,
    });
    console.log(JSON.stringify(summary, null, 2));
    process.exitCode = summary.fatal ? 1 : 0;
    return;
  }
  let lastLogged = 0;

  const summary = await runTriadCampaign({
    level1Count: config.level1Count,
    level2Count: config.level2Count,
    workers: config.workers,
    batchSize: config.batchSize,
    seedPrefix: config.seedPrefix,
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

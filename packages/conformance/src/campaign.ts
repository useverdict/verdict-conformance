import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { availableParallelism } from "node:os";
import { evaluateBundle } from "@useverdict/oracle";
import type { SemanticBundle } from "@useverdict/oracle";
import { assessLevel1Result, campaignBundle } from "./level1.js";
import { assessLevel2Result, campaignLevel2Bundle } from "./level2.js";
import { BundleWorker, evaluateAotBatch, evaluateTarget } from "./worker.js";
import type { WorkerCommand, TargetRequestResult, TargetWorkerResponse } from "./worker.js";
import { shrinkBundle } from "./shrinker.js";

import { Gates, replaySeeds } from "./gates.js";
import type { GateOptions } from "./gates.js";
import { scenarios } from "./scenarios.js";
import type { Dialect } from "./shape.js";

export type CampaignOptions = GateOptions & {
  dialect?: Dialect;
  includeProve?: boolean;
  workers: WorkerCommand[];
  aotWorkers?: WorkerCommand[];
  seeds?: number;
  aotSeeds?: number;
  seedPrefix?: string;
  concurrency?: number;
  batchSize?: number;
  strict?: boolean;
  outDir?: string;
};

export type Score = {
  partial: number;
  verifiedInlineOperations: number;
  unsupportedOperations: number;
  unsupportedReasons: Record<string, number>;

  passed: number;
  failed: number;
  skipped: number;
  signatures: Record<string, number>;
};

/** Compare deductive SDK results against the in-process reference evaluator. */
export function runLevel1Campaign(options: CampaignOptions) {
  return runCampaign(options, "level1", (seed) =>
    campaignBundle(seed, false, false, options.includeProve),
  );
}

/** Compare mapped-table SDK results against the in-process reference evaluator. */
export function runLevel2Campaign(options: CampaignOptions & { dialect?: "pg" | "sqlite" }) {
  const dialect = options.dialect ?? "pg";
  if (
    options.workers.some(
      (worker) =>
        (dialect === "sqlite" && worker.name === "postgres-mapped") ||
        (dialect === "pg" && worker.name === "sqlite-mapped"),
    )
  )
    throw new Error("Incompatible mapped worker and dialect");
  return runCampaign(options, "level2", (seed) =>
    campaignLevel2Bundle(seed, options.dialect ?? "pg", false, options.includeProve),
  );
}

export function runScenarios(options: CampaignOptions) {
  const corpus = scenarios(options.dialect ?? "pg");
  return runCampaign(
    { ...options, seeds: corpus.length },
    "scenarios",
    (seed) => corpus.find((b) => b.seed === seed)!,
    corpus.map((b) => b.seed),
  );
}

async function runCampaign(
  options: CampaignOptions,
  level: "level1" | "level2" | "scenarios",
  generate: (seed: string) => SemanticBundle,
  scenarioIds?: string[],
) {
  if (options.replayBaseline && !options.baseline)
    throw new Error("--replay-baseline requires --baseline");
  const seeds = options.seeds ?? 200;
  const aotSeeds = options.aotSeeds ?? (options.aotWorkers?.length ? Math.min(seeds, 250) : 0);
  const concurrency = options.concurrency ?? Math.min(availableParallelism(), 8);
  const batchSize = options.batchSize ?? 8;
  for (const [key, value] of Object.entries({ seeds, concurrency, batchSize, aotSeeds })) {
    if (!Number.isSafeInteger(value) || value < (key === "aotSeeds" ? 0 : 1))
      throw new Error("Invalid " + key);
  }
  if (!options.workers.length) throw new Error("At least one worker is required");
  if (aotSeeds && !options.aotWorkers?.length) throw new Error("AOT seeds require an AOT worker");
  const names = [
    ...options.workers.map((worker) => worker.name),
    ...(options.aotWorkers ?? []).flatMap((worker) => [
      worker.name + "-specialized",
      worker.name + "-shared",
    ]),
  ];
  if (new Set(names).size !== names.length) throw new Error("Duplicate worker name");
  const prefix = options.seedPrefix ?? level;
  const dialect = options.dialect ?? "pg";
  const suite = level === "level1" ? level : level + "-" + dialect;
  const gates =
    level === "scenarios" ||
    options.sqlOracle ||
    options.qualityGates ||
    options.baseline ||
    options.manifest ||
    options.requireTelemetry
      ? new Gates(suite, dialect, names, options)
      : undefined;
  const ordinary = scenarioIds ?? Array.from({ length: seeds }, (_, i) => prefix + "-" + i);
  const aot =
    level === "scenarios" && aotSeeds
      ? ordinary
      : Array.from({ length: aotSeeds }, (_, i) => prefix + "-aot-" + i);
  const ids =
    options.replayBaseline && gates && level !== "scenarios"
      ? replaySeeds(
          gates.entries,
          suite,
          options.workers.map((w) => w.name),
          ordinary,
          false,
        )
      : ordinary;
  const aotIds =
    options.replayBaseline && gates && level !== "scenarios"
      ? replaySeeds(gates.entries, suite, names.slice(options.workers.length), aot, true)
      : aot;
  const started = performance.now();
  const scores: Record<string, Score> = Object.create(null);
  const scoreFor = (name: string): Score =>
    (scores[name] ??= {
      passed: 0,
      failed: 0,
      skipped: 0,
      partial: 0,
      verifiedInlineOperations: 0,
      unsupportedOperations: 0,
      unsupportedReasons: {},
      signatures: {},
    });
  for (const command of options.workers) scoreFor(command.name);
  let fatal = false;
  let completed = 0;
  let cursor = 0;
  const recorded = new Set<string>();
  const assess = level === "level1" ? assessLevel1Result : assessLevel2Result;

  async function record(
    name: string,
    bundle: SemanticBundle,
    expected: ReturnType<typeof evaluateBundle>,
    response: TargetWorkerResponse,
    evaluate: (candidate: SemanticBundle) => Promise<TargetWorkerResponse>,
  ) {
    const score = scoreFor(name);
    if (gates) {
      const status = gates.evaluate(name, bundle, response, expected);
      if (name === "go-sqlgen-inline" && (status === "partial" || status === "passed"))
        recordPassingResult(score, name, bundle, response);
      else if (status === "baselined") score.skipped++;
      else score[status]++;
      return;
    }
    if (
      level === "level2" &&
      !response.ok &&
      ((["postgres-mapped", "sqlite-mapped"].includes(name) &&
        response.error.code === "UNSUPPORTED_BUNDLE") ||
        (name === "go-sqlgen-inline" &&
          response.error.code === "UNSUPPORTED_CAPABILITY" &&
          response.error.message.startsWith("sqlgen ")))
    ) {
      score.skipped++;
      return;
    }
    const failure = assess(name, bundle, expected, response);
    if (!failure) {
      recordPassingResult(score, name, bundle, response);
      return;
    }
    score.failed++;
    score.signatures[failure.signature] = (score.signatures[failure.signature] ?? 0) + 1;
    if (options.strict || !failure.known) fatal = true;
    const key = name + "-" + failure.signature;
    if (recorded.has(key)) return;
    recorded.add(key);
    console.error(name + " " + bundle.seed + ": " + failure.detail);
    const reproduces = async (candidate: SemanticBundle) => {
      const result = assess(name, candidate, evaluateBundle(candidate), await evaluate(candidate));
      return result?.signature === failure.signature && result.known === failure.known;
    };
    const shrunk = await shrinkBundle(bundle, { isFailing: reproduces, verifyFinal: reproduces });
    if (!shrunk.stats.verified) fatal = true;
    const directory = resolve(options.outDir ?? "reproducers");
    await mkdir(directory, { recursive: true });
    const filename = [name, bundle.seed, failure.signature].join("-").replace(/[^\w.-]/g, "_");
    await writeFile(
      resolve(directory, filename + ".json"),
      JSON.stringify(shrunk.stats.verified ? shrunk.bundle : bundle, null, 2) + "\n",
    );
  }

  async function loop() {
    const workers = options.workers.map(
      (command) =>
        new BundleWorker<TargetRequestResult>(
          command.executable,
          command.args,
          command.name,
          command.cwd,
        ),
    );
    try {
      while (!fatal) {
        const start = cursor;
        cursor += batchSize;
        if (start >= ids.length) break;
        for (let i = start; i < Math.min(ids.length, start + batchSize); i++) {
          const bundle = generate(ids[i]!);
          const expected = evaluateBundle(bundle);
          const responses = await Promise.all(
            workers.map((worker) => evaluateTarget(worker, bundle)),
          );
          for (const [j, response] of responses.entries()) {
            await record(options.workers[j]!.name, bundle, expected, response, (candidate) =>
              evaluateTarget(workers[j]!, candidate),
            );
          }
          completed++;
          if (fatal) break;
        }
      }
    } finally {
      await Promise.all(workers.map((worker) => worker.close()));
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.ceil(ids.length / batchSize)) }, loop),
  );
  const reachedAot = !fatal;
  if (!fatal && aotIds.length) {
    const bundles = aotIds.map((seed) => generate(seed));
    const expected = bundles.map(evaluateBundle);
    for (const command of options.aotWorkers ?? []) {
      for (const result of await evaluateAotBatch(bundles, command)) {
        for (const [i, bundle] of bundles.entries()) {
          await record(
            command.name + "-" + result.mode,
            bundle,
            expected[i]!,
            result.responses[i]!,
            async (candidate) =>
              (await evaluateAotBatch([candidate], command)).find((r) => r.mode === result.mode)!
                .responses[0]!,
          );
          if (fatal) break;
        }
        if (fatal) break;
      }
      if (fatal) break;
    }
  }
  const required = options.workers.map((worker) => worker.name);
  if (reachedAot && aotIds.length)
    required.push(
      ...(options.aotWorkers ?? []).flatMap((worker) => [
        worker.name + "-specialized",
        worker.name + "-shared",
      ]),
    );
  for (const name of required) {
    const score = scoreFor(name);
    if (!gates && score.passed + score.partial + score.failed === 0) {
      score.signatures["all-seeds-skipped"] = 1;
      console.error(name + ": all-seeds-skipped");
      fatal = true;
    }
  }
  return {
    requested: ids.length,
    completed,
    aotRequested: aotIds.length,
    scores,
    elapsedMs: performance.now() - started,
    fatal,
    ...gates?.finish(),
  };
}

/** Account for verified and unsupported inline operations in an otherwise matching response. */
export function recordPassingResult(
  score: Score,
  name: string,
  bundle: SemanticBundle,
  response: TargetWorkerResponse,
): void {
  let unsupported = 0;
  if (name === "go-sqlgen-inline" && response.ok) {
    for (const [r, request] of response.requests.entries()) {
      for (const [o, output] of request.operations.entries()) {
        if (output.result.kind === "unsupported") {
          unsupported++;
          const reason = output.result.reason;
          score.unsupportedReasons[reason] = (score.unsupportedReasons[reason] ?? 0) + 1;
        } else if (bundle.requests[r]!.operations[o]!.kind.startsWith("sql.")) {
          score.verifiedInlineOperations++;
        }
      }
    }
  }
  score.unsupportedOperations += unsupported;
  if (unsupported) score.partial++;
  else score.passed++;
}

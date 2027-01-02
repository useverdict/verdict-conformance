import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test } from "vitest";

const cli = resolve(import.meta.dirname, "../dist/cli.js");

test("portable CLI advertises all ten campaigns", () => {
  const help = execFileSync(process.execPath, [cli, "--help"], {
    encoding: "utf8",
    env: { ...process.env, PATH: "" },
  });
  for (const command of [
    "invariants",
    "frontend",
    "scripts",
    "level1",
    "level2",
    "negative",
    "reproducers",
    "scenarios",
    "fanout",
    "prove-fanout",
  ])
    expect(help).toContain(command);
});

test("portable campaigns compare multiple workers and replay the packaged fixtures", () => {
  const oracle = resolve(import.meta.dirname, "../../oracle/dist/cli.js");
  const worker = `${process.execPath} ${oracle} --stdio`;
  const negative = `${process.execPath} -e 'require("node:readline").createInterface({input:process.stdin}).on("line", line => console.log(JSON.stringify({id:JSON.parse(line).id,ok:true,rejected:true})))'`;
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, PATH: "" },
      }),
    );
  for (const level of ["level1", "level2"]) {
    const summary = run(
      level,
      "--worker",
      "one=" + worker,
      "--worker",
      "two=" + worker,
      "--seeds",
      "3",
      "--json",
    );
    expect(summary.completed).toBe(3);
    expect(summary.scores.one.passed).toBe(3);
    expect(summary.scores.two.passed).toBe(3);
  }
  const result = run(
    "negative",
    "--worker",
    "one=" + negative,
    "--worker",
    "two=" + negative,
    "--seeds",
    "3",
    "--json",
  );
  expect(result.scores.one.passed).toBe(3);
  expect(result.scores.two.passed).toBe(3);
  expect(
    run("reproducers", "--suite", "go", "--worker", worker, "--negative-worker", negative)
      .completed,
  ).toBe(2);
  expect(run("reproducers", "--suite", "ts", "--worker", worker).completed).toBe(7);
  expect(
    run(
      "reproducers",
      "--suite",
      "ts",
      "--worker",
      "postgres-1to1=" + worker,
      "--worker",
      "sqlite-split=" + worker,
      "--worker",
      "postgres-mapped=" + worker,
      "--worker",
      "sqlite-mapped=" + worker,
    ).completed,
  ).toBe(7);
  expect(run("reproducers", "--suite", "ts", "--worker", "postgres-1to1=" + worker).completed).toBe(
    3,
  );
}, 30000);

test("repeatable AOT commands evaluate both compilation modes", () => {
  const oracle = resolve(import.meta.dirname, "../../oracle/dist/index.js");
  const script = `import { evaluateBundle } from ${JSON.stringify(oracle)}; let input = ""; for await (const chunk of process.stdin) input += chunk; const responses = input.trim().split("\\n").map(line => { const {id, bundle} = JSON.parse(line); return {id, ok:true, requests:evaluateBundle(bundle)}; }); console.log(JSON.stringify(["specialized","shared"].map(mode => ({mode,responses}))));`;
  const aot = `${process.execPath} --input-type=module -e '${script}'`;
  const worker = `${process.execPath} ${resolve(import.meta.dirname, "../../oracle/dist/cli.js")} --stdio`;
  const dir = mkdtempSync(resolve(tmpdir(), "baseline-"));
  const baseline = resolve(dir, "baseline.json");
  const entries = [
    { target: "worker-1", seed_or_scenario: "level1-11" },
    { target: "a-shared", seed_or_scenario: "level1-aot-12" },
  ].map((entry) => ({ ...entry, suite: "level1", check_id: "error/EVALUATION_ERROR" }));
  const run = (...flags: string[]) =>
    spawnSync(
      process.execPath,
      [
        cli,
        "level1",
        "--worker",
        worker,
        "--aot-worker",
        "a=" + aot,
        "--aot-worker",
        "b=" + aot,
        "--seeds",
        "1",
        "--aot-seeds",
        "2",
        "--json",
        ...flags,
      ],
      { encoding: "utf8", env: { ...process.env, PATH: "" } },
    );
  try {
    writeFileSync(baseline, JSON.stringify(entries));
    const smoke = run("--baseline", baseline);
    expect(smoke.status).toBe(0);
    const summary = JSON.parse(smoke.stdout);
    expect(summary).toMatchObject({ completed: 1, aotRequested: 2 });
    for (const name of ["a-specialized", "a-shared", "b-specialized", "b-shared"])
      expect(summary.scores[name].passed).toBe(2);
    const full = run("--baseline", baseline, "--replay-baseline");
    expect(full.status).toBe(1);
    const replay = JSON.parse(full.stdout);
    expect(replay).toMatchObject({ completed: 2, aotRequested: 3, fatal: true });
    expect(replay.issues).toEqual(
      entries.map((entry) => "Unevaluated baseline " + JSON.stringify(entry)),
    );
    writeFileSync(baseline, JSON.stringify([{ ...entries[0], seed_or_scenario: "level1-0" }]));
    expect(JSON.parse(run("--baseline", baseline).stdout).issues).toEqual([
      expect.stringContaining("error/EVALUATION_ERROR"),
    ]);
    writeFileSync(baseline, JSON.stringify([...entries, entries[0]]));
    expect(run("--baseline", baseline).stderr).toContain("Duplicate baseline entry");
    writeFileSync(baseline, JSON.stringify([...entries, { ...entries[0], target: "" }]));
    expect(run("--baseline", baseline).stderr).toContain("Invalid baseline entry");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("baseline replay requires a baseline", () => {
  const result = spawnSync(process.execPath, [cli, "level2", "--replay-baseline"], {
    encoding: "utf8",
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("--replay-baseline requires --baseline");
});

test("rejects missing reproducer workers and incompatible mapped dialects", async () => {
  const { runReproducers } = await import("../src/reproducers.js");
  const { runLevel2Campaign } = await import("../src/campaign.js");
  await expect(runReproducers({ suite: "ts", workers: [] })).rejects.toThrow();
  await expect(
    runReproducers({ suite: "go", workers: [{ name: "x", executable: "unused", args: [] }] }),
  ).rejects.toThrow();
  expect(() =>
    runLevel2Campaign({
      workers: [{ name: "postgres-mapped", executable: "unused", args: [] }],
      dialect: "sqlite",
    }),
  ).toThrow();
  expect(() =>
    runLevel2Campaign({ workers: [{ name: "sqlite-mapped", executable: "unused", args: [] }] }),
  ).toThrow();
});

test("accepts unnamed and named environment-prefixed worker commands", () => {
  const oracle = resolve(import.meta.dirname, "../../oracle/dist/cli.js");
  for (const prefix of ["FOO=bar ", "go=FOO=bar "]) {
    const output = execFileSync(
      process.execPath,
      [
        cli,
        "level1",
        "--worker",
        `${prefix}${process.execPath} ${oracle} --stdio`,
        "--seeds",
        "1",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(JSON.parse(output).fatal).toBe(false);
  }
});

test("marks a worker that skips every seed fatal", async () => {
  const { runLevel2Campaign } = await import("../src/campaign.js");
  const script = `require('node:readline').createInterface({input:process.stdin}).on('line', line => console.log(JSON.stringify({id:JSON.parse(line).id,ok:false,error:{code:'UNSUPPORTED_BUNDLE',message:'skip'}})))`;
  const result = await runLevel2Campaign({
    workers: [{ name: "postgres-mapped", executable: process.execPath, args: ["-e", script] }],
    seeds: 1,
  });
  expect(result.fatal).toBe(true);
  expect(result.scores["postgres-mapped"]?.signatures["all-seeds-skipped"]).toBe(1);
});

test("Level 1 selects the SQLite analyzer and rejects invalid dialects", () => {
  const worker = `${process.execPath} -e 'require("node:readline").createInterface({input:process.stdin}).on("line", line => {const {id,bundle}=JSON.parse(line);console.log(JSON.stringify({id,ok:true,requests:bundle.requests.map(r=>({id:r.id,operations:r.operations.map(op=>({id:op.id,result:{kind:"boolean",value:false},telemetry:{sql:["SELECT ?1"],paramCount:1}}))}))}));})'`;
  const run = (dialect: string) =>
    spawnSync(
      process.execPath,
      [
        cli,
        "level1",
        "--worker",
        worker,
        "--seeds",
        "1",
        "--dialect",
        dialect,
        "--require-telemetry",
      ],
      { encoding: "utf8" },
    );
  const sqlite = JSON.parse(run("sqlite").stdout);
  expect(Object.keys(sqlite.vectors["worker-1"]).length).toBeGreaterThan(0);
  expect(run("").stderr).toContain("Invalid dialect");
  expect(run("invalid").stderr).toContain("Invalid dialect");
});

test("proof and SQL limits reject invalid combinations", () => {
  for (const [args, error] of [
    [["level2", "--sql-oracle-release", "file"], "requires --sql-oracle blood"],
    [["level2", "--sql-oracle", "blood", "--sql-oracle-release", " "], "and a path"],
    [
      [
        "level2",
        "--sql-oracle",
        "blood-strict",
        "--sql-oracle-release",
        "file",
        "--sql-oracle-wasm",
        "wasm",
      ],
      "mutually exclusive",
    ],
    [["level1", "--sql-oracle", "blood"], "level2 or scenarios"],
    [["level2", "--sql-oracle", "unknown"], "Expected --sql-oracle blood or blood-strict"],
    [
      ["scenarios", "--sql-oracle-wasm", "local.wasm"],
      "requires --sql-oracle blood or blood-strict",
    ],
    [["level1", "--max-subquery-depth", "1"], "quality-gates"],
    [["level1", "--level", "1"], "prove-fanout"],
    [["prove-fanout", "--level", "3"], "level"],
    [["prove-fanout", "--dialect", "mysql"], "dialect"],
    [["prove-fanout", "--rows", "8"], "fanout"],
    [["prove-fanout", "--max-actual-rows", "1.5"], "max-actual-rows"],
    [["prove-fanout", "--worker", "true", "--level", "0"], "level"],
  ] as const) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
  }
});

test("prove-fanout forwards SQLite and deductive options without requiring plans", () => {
  const script = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,bundle}=JSON.parse(line);
 if(bundle.level!=="deductive"||!bundle.renderedPolicyVd.includes("sqlite")) process.exit(2);
 const operations=bundle.requests[0].operations.map(op=>({id:op.id,result:{kind:"boolean",value:true}}));
 console.log(JSON.stringify({id,ok:true,requests:[{id:"request",operations}]}));
 })`;
  const run = spawnSync(
    process.execPath,
    [
      cli,
      "prove-fanout",
      "--worker",
      process.execPath + " -e '" + script + "'",
      "--level",
      "1",
      "--dialect",
      "sqlite",
      "--json",
    ],
    { encoding: "utf8" },
  );
  expect(run.status).toBe(1);
  const report = JSON.parse(run.stdout);
  expect(report.actualRows).toEqual({});
  expect(report.issues).toHaveLength(8);
  expect(report.issues.every((issue: string) => issue.endsWith("expected proof"))).toBe(true);
});

test.each(["blood", "blood-strict"])(
  "%s uses the CLI compiler ahead of the environment",
  (mode) => {
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "level2",
        "--worker",
        "test=unused",
        "--sql-oracle",
        mode,
        "--sql-oracle-wasm",
        "missing-cli.wasm",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          VERDICT_BLOOD_WASM: "missing-env.wasm",
          VERDICT_BLOOD_RELEASE: "missing-env.json",
        },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing-cli.wasm");
  },
);

test.each(["blood", "blood-strict"])(
  "%s uses the CLI release ahead of both environment paths",
  (mode) => {
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "level2",
        "--worker",
        "test=unused",
        "--sql-oracle",
        mode,
        "--sql-oracle-release",
        "missing-cli.json",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          VERDICT_BLOOD_WASM: "missing-env.wasm",
          VERDICT_BLOOD_RELEASE: "missing-env.json",
        },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing-cli.json");
  },
);

test("invariants selects SQLite and includes proofs by default", () => {
  const oracle = resolve(import.meta.dirname, "../../oracle/dist/cli.js");
  const report = JSON.parse(
    execFileSync(
      process.execPath,
      [
        cli,
        "invariants",
        "--worker",
        process.execPath + " " + oracle + " --stdio",
        "--level",
        "2",
        "--dialect",
        "sqlite",
        "--seeds",
        "0",
        "--json",
      ],
      { encoding: "utf8" },
    ),
  );
  expect(report).toMatchObject({ cases: 5, passed: 5, fatal: false });
});

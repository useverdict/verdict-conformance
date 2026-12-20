# `@useverdict/conformance`

`@useverdict/conformance` is the portable differential fuzzing harness and CLI for Verdict SDKs. It generates deterministic `SemanticBundle` workloads, compares candidate SDK workers against [`@useverdict/oracle`](../oracle/README.md) in-process, shrinks failing cases via delta debugging, and replays fixed historical regressions in pure Node.js without a Lean 4 or Soufflé toolchain.

In [`useverdict/verdict-conformance`](https://github.com/useverdict/verdict-conformance), `@useverdict/oracle` and the shared workload generator are verified continuously against the Lean 4 `verdict-spec` executable specification and 64-bit Soufflé. SDK repositories pin `@useverdict/conformance` directly in pull request and `main`-branch CI workflows so compiler and adapter changes are checked against the certified reference semantics in seconds.

## CLI quickstart

Point `verdict-conformance` at one or more line-delimited JSON SDK workers (`[name=]command`):

```sh
# Level 1: deductive policy evaluation (recursion, stratified negation, deny dominance, request isolation)
verdict-conformance level1 \
  --worker "sqlite-split=node ./test/conformance-worker/dist/cli.js --stdio --backend sqlite-split" \
  --worker "postgres-1to1=node ./test/conformance-worker/dist/cli.js --stdio --backend postgres-1to1" \
  --seeds 200

# Level 2: physical mapped-table SQL projection and pushdown (--dialect pg or sqlite, optional AOT workers)
verdict-conformance level2 \
  --dialect pg \
  --worker "go-pgx=./bin/drtworker --stdio --adapter pgx" \
  --worker "go-stdsql=./bin/drtworker --stdio --adapter stdsql" \
  --aot-worker "go-aot=./bin/drtworker --aot-batch --aot-mode both --aot-driver pgx" \
  --seeds 200 --aot-seeds 25 --strict

# Negative: mutated .vd policies and host-SQL templates must return structured responses without panics or hangs
verdict-conformance negative \
  --worker "go-negative=./bin/drtworker --negative-stdio" \
  --seeds 200 --strict

# Reproducers: replay bundled regression fixtures shipped with the package
verdict-conformance reproducers \
  --suite go \
  --worker "go-sqlgen-inline=./bin/drtworker --stdio --adapter pgx --sqlgen-inline" \
  --negative-worker "go-negative=./bin/drtworker --negative-stdio"
```

When a discrepancy occurs, `verdict-conformance` minimizes the failing `SemanticBundle` across requests, rules, facts, table rows, and candidate domains before writing `<target>-<seed>-<signature>.json` to `--out-dir` (`reproducers/` by default). Passing `--strict` treats every discrepancy, including modeled open SDK regressions, as a non-zero exit failure.

## Commands

| Command       | Purpose                                                                                       | Key options                                                                                                                 |
| ------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `level1`      | Compare deductive evaluation (`authorize`, `enumerate`, `filter`, `query`) against the oracle | `--worker [name=]cmd`, `--aot-worker [name=]cmd`, `--seeds` (`200`), `--aot-seeds`, `--workers`, `--batch-size`, `--strict` |
| `level2`      | Compare mapped physical SQL tables (`@table`, `@where`, `sql.exists`, `sql.enumerate`)        | `level1` options plus `--dialect pg\|sqlite` (`pg` default)                                                                 |
| `negative`    | Mutate policies and host-SQL templates; fail on unhandled crashes, panics, or timeouts        | `--worker [name=]cmd`, `--seeds` (`1000`), `--timeout-ms` (`5000`), `--strict`, `--out-dir`, `--json`                       |
| `reproducers` | Verify bundled historical regression fixtures (`go`, `ts`, or both when `--suite` is omitted) | `--suite go\|ts`, `--worker [name=]cmd`, `--negative-worker [name=]cmd`                                                     |

## Programmatic API

All campaign runners, deterministic generators, shrinkers, and NDJSON worker clients are exported from the package root:

```ts
import {
  campaignBundle,
  runLevel1Campaign,
  runLevel2Campaign,
  runNegativeCampaign,
  shrinkBundle,
} from "@useverdict/conformance";

const summary = await runLevel1Campaign({
  workers: [
    {
      name: "go-dynamic",
      executable: "./bin/drtworker",
      args: ["--stdio"],
    },
  ],
  seeds: 200,
  strict: true,
});

if (summary.fatal) {
  process.exitCode = 1;
}
```

Workers communicate over `stdin`/`stdout` using the line-delimited JSON `WorkerRequest` and `WorkerResponse` wire types exported by [`@useverdict/oracle`](../oracle/README.md). Batch ahead-of-time codegen workers (`--aot-worker`) read line-delimited JSON `{ "id": string, "bundle": SemanticBundle }` envelopes from `stdin` until EOF and write `[{ "mode": "specialized" | "shared", "responses": WorkerResponse[] }]` to `stdout`.

## License

Licensed under Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

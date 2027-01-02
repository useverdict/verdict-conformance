# `@useverdict/conformance`

`@useverdict/conformance` is the portable differential fuzzing harness and CLI for Verdict SDKs. It generates deterministic `SemanticBundle` workloads, runs bundled SQL scenario suites, compares candidate SDK workers against [`@useverdict/oracle`](../oracle/README.md) in-process, checks emitted SQL telemetry and query plans against structural gates and known-failure baselines, shrinks failing cases via delta debugging, and replays fixed historical regressions in pure Node.js without a Lean 4 or Soufflé toolchain.

In [`useverdict/verdict-conformance`](https://github.com/useverdict/verdict-conformance), `@useverdict/oracle` and the shared workload generator are verified continuously against the Lean 4 `verdict-spec` executable specification and 64-bit Soufflé. SDK repositories pin `@useverdict/conformance` directly in pull request and `main`-branch CI workflows so compiler and adapter changes are checked against the certified reference semantics in seconds.

## CLI quickstart

Install `@useverdict/oracle` alongside `@useverdict/conformance`. The CLI and library require oracle `^0.2.0` as a peer dependency.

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

# Scenarios: bundled SQL authorization corpus with strict telemetry, CST/EXPLAIN gates, and known-failure baseline enforcement
verdict-conformance scenarios \
  --dialect pg \
  --worker "go-pgx=./bin/drtworker --stdio --adapter pgx" \
  --manifest ./conformance-manifest.json \
  --baseline ./conformance-baseline.json \
  --require-telemetry

# Frontend: .vd frontend language, validation, and profile conformance
verdict-conformance frontend --blood-wasm ./verdict.wasm \
  --worker "frontend=./frontend-worker --stdio"


# Scripts: stateful multi-step ScriptBundle differential testing (--seeds defaults to 200)
verdict-conformance scripts --seeds 200 \
  --worker "scripts=./script-worker --stdio"

# Negative: mutated .vd policies and host-SQL templates must return structured responses without panics or hangs
verdict-conformance negative \
  --worker "go-negative=./bin/drtworker --negative-stdio" \
  --seeds 200 --strict

# Reproducers: replay bundled regression fixtures shipped with the package
verdict-conformance reproducers \
  --suite go \
  --worker "go-sqlgen-inline=./bin/drtworker --stdio --adapter pgx --sqlgen-inline" \
  --negative-worker "go-negative=./bin/drtworker --negative-stdio"

# Fanout: verify PostgreSQL point-check and small-subtree row budgets on 5,000-row datasets
verdict-conformance fanout \
  --worker "go-pgx=./bin/drtworker --stdio --adapter pgx" \
  --rows 5000 --max-actual-rows 50
```

In legacy `level1` and `level2` runs (without gate flags), a discrepancy causes `verdict-conformance` to minimize the failing `SemanticBundle` across requests, rules, facts, table rows, and candidate domains before writing `<target>-<seed>-<signature>.json` to `--out-dir` (`reproducers/` by default). Passing `--strict` treats every discrepancy, including modeled open SDK regressions, as a non-zero exit failure.

## Commands

| Command        | Purpose                                                                                                   | Key options                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `level1`       | Compare deductive evaluation (`authorize`, `enumerate`, `filter`, `query`) against the oracle             | `--dialect pg\|sqlite` (`pg` default), `--worker [name=]cmd`, `--aot-worker [name=]cmd`, `--seeds` (`200`), `--aot-seeds`, `--workers`, `--batch-size`, `--strict`, `--include-prove`, `--quality-gates [--max-union-branches N] [--max-repeated-table-refs N] [--max-sql-bytes N] [--max-subquery-depth N]`, `--baseline PATH`, `--replay-baseline`, `--manifest PATH`, `--require-telemetry` |
| `level2`       | Compare mapped physical SQL tables (`@table`, `@where`, `sql.exists`, `sql.enumerate`)                    | Same options as `level1`                                                                                                                                                                                                                                                                                                                                                                       |
| `scenarios`    | Run the 19 committed `.vd` scenarios (38 `pg` and `sqlite` variants) in strict gate mode                  | `--dialect pg\|sqlite` (`pg` default), `--worker [name=]cmd`, `--aot-worker [name=]cmd`, `--workers`, `--batch-size`, `--quality-gates [--max-union-branches N] [--max-repeated-table-refs N] [--max-sql-bytes N] [--max-subquery-depth N]`, `--baseline PATH`, `--replay-baseline`, `--manifest PATH`, `--require-telemetry`, `--json`                                                        |
| `frontend`     | Check frontend acceptance and metadata against Blood                                                      | `--blood-wasm PATH`, `--worker [name=]cmd`, `--syntax-only-worker [name=]cmd`, `--seeds N`, `--json`                                                                                                                                                                                                                                                                                           |
| `scripts`      | Compare script snapshots and verify proof witnesses                                                       | `--worker [name=]cmd`, `--allow-policy-swaps`, `--allow-mutable-rules`, `--seeds N`, `--out-dir DIR`, `--json`                                                                                                                                                                                                                                                                                 |
| `prove-fanout` | Check proof witnesses and PostgreSQL row counts                                                           | `--worker [name=]cmd`, `--dialect pg\|sqlite`, `--level 1\|2`, `--max-actual-rows N`, `--json`                                                                                                                                                                                                                                                                                                 |
| `fanout`       | Run 4 PostgreSQL fanout workloads and enforce a per-operation `EXPLAIN (ANALYZE, FORMAT JSON)` row budget | `--worker [name=]cmd`, `--rows` (`5000`, minimum `5`), `--max-actual-rows` (`50`), `--json`                                                                                                                                                                                                                                                                                                    |
| `negative`     | Mutate policies and host-SQL templates; fail on unhandled crashes, panics, or timeouts                    | `--worker [name=]cmd`, `--seeds` (`1000`), `--timeout-ms` (`5000`), `--strict`, `--out-dir`, `--json`                                                                                                                                                                                                                                                                                          |
| `reproducers`  | Verify bundled historical regression fixtures (`go`, `ts`, or both when `--suite` is omitted)             | `--suite go\|ts`, `--worker [name=]cmd`, `--negative-worker [name=]cmd`                                                                                                                                                                                                                                                                                                                        |

## SQL telemetry, gates, and baseline enforcement

`scenarios` always runs in strict gate mode. `level1` and `level2` enter strict gate mode when you pass any of `--quality-gates`, `--baseline`, `--manifest`, or `--require-telemetry`; otherwise they run in legacy mode. Passing gate flags to `negative`, `reproducers`, or `fanout` exits with an error.

In gate mode, the JSON summary includes `issues`, `skipped` (manifest-budget skip counts per target), `vectors` (per-target SQL shape metrics), `differences` (cross-target shape vector deltas), and `fatal` (`true` when `issues` is non-empty). When a worker returns an error response matched by an active baseline entry, `Gates.evaluate` returns `"baselined"` instead of `"failed"`; `verdict-conformance` campaigns (`runLevel1Campaign`, `runLevel2Campaign`, `runScenarios`) report those baselined errors under `scores[target].skipped` without incrementing the top-level `skipped` map or consuming the target's manifest skip budget.

### Optional Blood SQL oracle (`--sql-oracle blood|blood-strict`)

Pass `--sql-oracle blood` or `--sql-oracle blood-strict` (or `sqlOracle: "blood" | "blood-strict"` on `GateOptions`) on `level2` or `scenarios` to compare worker-emitted SQL against the reference Blood WebAssembly compiler (`verdict-blood`). The oracle is off by default; passing `--sql-oracle` to any other command or passing any value other than `blood` or `blood-strict` exits with an error.

Passing `--sql-oracle blood` or `--sql-oracle blood-strict` puts `level2` into strict gate mode alongside `--quality-gates`, `--baseline`, `--manifest`, and `--require-telemetry` (`scenarios` always runs in strict gate mode).

- **Modes and baseline handling:**
  - `blood`: Emits only `<requestId>/<operationId>/sql-oracle/plan-shape` checks and ignores `normalized-cst` baseline entries so shared baselines do not report stale or unevaluated `normalized-cst` entries.
  - `blood-strict`: Emits both `<requestId>/<operationId>/sql-oracle/plan-shape` and `<requestId>/<operationId>/sql-oracle/normalized-cst` checks.
- **Eligible operations:** Runs on `physical-sql` bundles carrying the active dialect's mapped capability (`core-mapped-pg` for `pg` or `core-mapped-sqlite` for `sqlite`) for set operations that emit non-empty SQL telemetry (`authorize`, `enumerate`, `query`, `sql.exists`, `sql.enumerate`).
- **Candidate queries:** The oracle extracts policy fragments from recognized `sql.exists` and `sql.enumerate` host queries, including paired columns. It compares compiler CTEs, joins, and fences inside those fragments.
- **Surface normalization:** The oracle normalizes SQLite `main`, PostgreSQL `public`, and `fuzz_`/`vconf_` sandbox qualifiers on declared physical tables. It treats equivalent null tests, `!=` and `<>`, and equivalent cast type spellings alike.
- **Skipped operations:** Skips `level1`, bundles without mapped `physical-sql` capabilities, `prove`, `filter`, `unsupported` operations, and operations that omit telemetry or return `sql: []`.
- **Checks and baseline IDs:** Emits per-operation checks governed by the same `--baseline` rules as other gate checks:
  - `<requestId>/<operationId>/sql-oracle/plan-shape` (`blood` and `blood-strict`): Fails when Blood compilation fails, Blood returns a static result while the worker emits SQL, or the target exceeds Blood’s counts for recursive or non-recursive CTEs, `UNION` branches, default or `MATERIALIZED` CTEs, `LATERAL`, `OFFSET 0`, or scans of any physical table. A bare `SELECT * FROM table` CTE without a `MATERIALIZED` barrier counts as one scan per reference. `blood-strict` requires exact shape equality.
  - `<requestId>/<operationId>/sql-oracle/normalized-cst` (`blood-strict` only): Fails when the alpha-normalized SQL CST diverges from Blood's output (normalizing CTE and source aliases, derived column names, parameter slots, and `AND`/`OR` operand order while preserving physical names and correlated references).
- **Release manifest:** Pass `--sql-oracle-release PATH` with either Blood mode, set `sqlOracleRelease` on `GateOptions`, or set `VERDICT_BLOOD_RELEASE`. The JSON file must provide `version`, `archiveUrl`, `archiveSha256`, `wasmEntry`, and `wasmSha256`. The oracle verifies both digests and caches the binary under `blood/<version>/verdict.wasm`. Choose one path flag. Either explicit path overrides both environment variables. With no explicit path, set at most one of `VERDICT_BLOOD_WASM` and `VERDICT_BLOOD_RELEASE`.
- **WASM artifact, on-demand cache, and overrides:** Ships release metadata only in `fixtures/verdict-blood.json` (pinned to `useverdict/verdict-blood` `v0.0.6`, commit `13a7a47570bd7bc3c4be9b0a049e1a14bf3d5836`) with no committed `.wasm` binary and no new runtime dependencies. On demand, the oracle downloads the pinned release archive, verifies both the archive and extracted `verdict.wasm` SHA-256 digests, and atomically writes `blood/v0.0.6/verdict.wasm` under `$VERDICT_CONFORMANCE_CACHE_DIR` or `${XDG_CACHE_HOME:-~/.cache}/verdict-conformance` (falling back to `<tmpdir>/verdict-conformance`). To load a local binary instead—bypassing download and SHA-256 verification—pass `--sql-oracle-wasm <path>` (`sqlOracleWasm` on `GateOptions`) or set `VERDICT_BLOOD_WASM` (the explicit CLI/option path takes precedence over `VERDICT_BLOOD_WASM`; passing `--sql-oracle-wasm` without `--sql-oracle` exits with an error).

### Worker telemetry contract

Workers may attach an optional `telemetry` object to each operation result in `requests[].operations[]`:

```json
{
  "id": "exists",
  "result": { "kind": "values", "values": [] },
  "telemetry": {
    "sql": ["SELECT ... WHERE c0 = $1"],
    "paramCount": 1,
    "explain": [{ "Plan": { "Node Type": "Index Scan", "Relation Name": "share_rows" } }]
  }
}
```

- `sql` must be an array of non-empty SQL strings. An empty array (`sql: []`) is valid only when `paramCount` is `0`, representing a static zero-query decision that bypasses SQL CST and EXPLAIN checks.
- `paramCount` must be a non-negative integer.
- `explain` is optional. For `pg`, pass the JSON array returned by `EXPLAIN (FORMAT JSON)`. For `sqlite`, pass a non-empty array of `EXPLAIN QUERY PLAN` rows where each entry is a detail string, a tuple with the detail string at index `3`, or an object with a `detail` string (including recursive `SETUP`/`RECURSIVE STEP` and `EXISTS`/`IN`/`ROW VALUE` subquery rows). Index-scan checks apply only to observed scans on bound columns leading a declared B-tree index (for PostgreSQL via `Index Cond`, `Bitmap Heap Scan` `Recheck Cond`, or a declared `Index Name` on the scan or child `Bitmap Index Scan`; for SQLite via the parenthesized `USING ... INDEX` or `PRIMARY KEY` condition, including `rowid` for `id`). Planner-pruned tables (such as constant `Result` plans) pass without failing `explain`.
- When `--require-telemetry` is set (or `requireTelemetry: true` in the target manifest), every operation whose `result.kind` is not `"unsupported"` must include valid `telemetry`. When telemetry is optional and omitted (as with stock pinned SDK workers), gate mode still enforces semantic parity, skip budgets, and baseline checks, and skips CST, shape-vector, and EXPLAIN checks for those operations.

### Target manifest (`--manifest`)

Pass a JSON manifest to declare per-target skip budgets, telemetry requirements, deferred capabilities, skippable unsupported reasons, and skippable worker error codes:

```json
{
  "targets": [
    {
      "target": "go-pgx",
      "dialect": "pg",
      "requireTelemetry": true,
      "skipped": 0,
      "capabilities": {
        "inline-sql": "active",
        "aot-specialized": "active",
        "aot-shared": "deferred"
      },
      "skipCodes": ["UNSUPPORTED_BUNDLE"],
      "skipMessages": ["unsupported capability"],
      "skipReasons": ["context-relation"]
    }
  ]
}
```

When `--manifest` is supplied, every active worker target name (including `<aot-worker>-specialized` and `<aot-worker>-shared`) must have a unique entry matching the run's `--dialect`. Entries for the other dialect are ignored.

- `target`: Worker target name.
- `dialect`: `"pg"` or `"sqlite"`.
- `skipped`: Non-negative integer skip budget for the target. Exceeding it fails `skip-budget`.
- `requireTelemetry` (optional): Boolean. Enforces telemetry for this target without requiring `--require-telemetry` globally.
- `minVerifiedInlineOperations` (optional): Non-negative integer floor for verified inline `sql.*` operations on the target.
- `capabilities` (optional): Map of `"inline-sql"`, `"aot-specialized"`, or `"aot-shared"` to `"active"` or `"deferred"`. Setting `"inline-sql": "deferred"` lets `sql.*` operations return `{ "kind": "unsupported", "reason": "..." }` against the target's skip budget instead of failing `<requestId>/<operationId>/unsupported`.
- `skipCodes` (optional): Array of worker error codes (`response.error.code`) counted as skips against `skipped` instead of failing `error/<code>` or `telemetry`.
- `skipMessages` (optional): Array of non-empty strings restricting `skipCodes` to exact `response.error.message` matches. When omitted, any error message with a listed code counts as a skip.
- `skipReasons` (optional): Array of non-empty operation `unsupported` reason strings allowed on `sql.*` operations against the target's `skipped` budget instead of failing `<requestId>/<operationId>/unsupported` (`"mixed-storage-authorized-ids"` applies only to `sql.enumerate`).

### Known-failure baseline (`--baseline`)

Pass a JSON array of known failing checks to enforce a failure baseline across runs. The repository root ships `conformance-baseline.json` for tracking active baseline entries across CI runs.

```json
[
  {
    "target": "postgres-1to1",
    "suite": "level1",
    "seed_or_scenario": "level1-4",
    "check_id": "error/EVALUATION_ERROR",
    "message": "req_1/sqle_4 sql.exists [nonlinear-recursion]: EngineError: A recursive SELECT requires more than one working relation reference."
  }
]
```

Each entry must be unique and specify non-empty strings for `target`, `suite`, `seed_or_scenario`, and `check_id`, plus an optional `message` string on `error/*` checks. Standard CLI suites are `level1`, `level2-pg`, `level2-sqlite`, `scenarios-pg`, and `scenarios-sqlite`, and callers using `Gates` programmatically may also pass custom suite names (such as `parity`).

- `message` (optional): Non-empty string allowed only when `check_id` starts with `error/`. Matches the exact first line of the worker diagnostic (`detail.split("\n", 1)[0]`), so a different diagnostic under the same error code fails the baseline.

By default, `--baseline` validates the entire baseline file up front, then checks both directions for evaluated `(target, seed)` pairs in the active suite:

- **New failure:** A failing check without a baseline entry, or an `error/*` failure whose first diagnostic line disagrees with `message`, fails the run.
- **Stale baseline:** A passing check on an evaluated `(target, seed)` pair that still appears in the baseline fails the run so fixed issues are removed immediately.
- **Scoped seed sets by default:** Baseline entries for unevaluated `(target, seed)` pairs outside `--seeds` or `--aot-seeds` are neither replayed nor reported as missing unless `--replay-baseline` is enabled.

Pass `--replay-baseline` (or `replayBaseline: true` on `GateOptions`) to enforce full baseline replay and completion:

- **Requires `--baseline`:** Passing `--replay-baseline` without `--baseline` exits with an error.
- **Seed-set expansion (`level1`, `level2`):** Expands both ordinary and AOT seed sets with all matching scoped baseline seeds and requires every scoped baseline entry to be observed at completion.
- **Strict completion (`scenarios`):** `scenarios` accepts `--replay-baseline` to require every scoped baseline entry to be observed at completion without altering the fixed scenario corpus.

### Optional SQL quality gates (`--quality-gates`)

Pass `--quality-gates` (or `qualityGates: true` on `GateOptions`) on `level1`, `level2`, or `scenarios` to enforce seven zero-tolerance SQL hygiene checks on emitted telemetry (`leaf-fences`, `wrapper-selects`, `non-recursive-laterals`, `redundant-predicates`, `exists-alias`, `boolean-wrappers`, and `escape-strings`). Pair `--quality-gates` with optional non-negative integer ceilings to bound query size and fanout:

- `--max-union-branches N` (`maxUnionBranches`): Maximum `UNION` branch count per operation.
- `--max-repeated-table-refs N` (`maxRepeatedTableRefs`): Maximum references to any single base table within a statement.
- `--max-subquery-depth N` (`maxSubqueryDepth`) limits the number of nested subqueries. A flat query has depth zero.
- `--max-sql-bytes N` (`maxSqlBytes`): Maximum cumulative UTF-8 byte length across an operation's emitted SQL statements.

Passing any ceiling flag without `--quality-gates` exits with an error. Quality checks follow the same `--baseline` enforcement rules as structural checks.

### Check IDs

| Check ID                                           | Scope     | Fails when                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `error/<code>`                                     | Bundle    | Worker returns a non-skipped error code other than `INVALID_TELEMETRY`                                                                                                                                                                                                                                                                                                      |
| `semantic`                                         | Bundle    | Response request or operation shape (counts or IDs) does not match the bundle                                                                                                                                                                                                                                                                                               |
| `skip-budget`                                      | Bundle    | Target skipped bundle count exceeds its manifest `skipped` budget (default `0`)                                                                                                                                                                                                                                                                                             |
| `telemetry`                                        | Bundle    | Worker fails with `INVALID_TELEMETRY`                                                                                                                                                                                                                                                                                                                                       |
| `<requestId>/<operationId>/unsupported`            | Operation | Operation returns `unsupported` without a deferred `inline-sql` capability or matching `skipReasons` entry on a `sql.*` operation                                                                                                                                                                                                                                           |
| `<requestId>/<operationId>/semantic`               | Operation | Operation result diverges from `@useverdict/oracle`                                                                                                                                                                                                                                                                                                                         |
| `<requestId>/<operationId>/telemetry`              | Operation | Required operation telemetry is missing or fails shape validation (blank `sql` strings, negative/non-integer `paramCount`, or empty `sql` with `paramCount > 0`)                                                                                                                                                                                                            |
| `<requestId>/<operationId>/parse`                  | Operation | Emitted SQL fails CST parsing for the active dialect                                                                                                                                                                                                                                                                                                                        |
| `<requestId>/<operationId>/native`                 | Operation | Homogeneous, non-polymorphic `physical-sql` dependencies (excluding overloaded `sourceName`/`inputWildcards` shapes and `uuid` `@context` predicates) emit boxed term operations (`to_jsonb`, `json_extract`, `#>> '{}'`, non-literal/non-empty-source `t<N>_tag`) or `text` casts on non-text columns (exempting outer literal-tagged `filter` result serialization casts) |
| `<requestId>/<operationId>/recursion`              | Operation | `WITH RECURSIVE` usage does not match dependency cycles (allowing staged nested recursive CTEs), lacks a recursive CTE, or exceeds the dependency cycle count across statements                                                                                                                                                                                             |
| `<requestId>/<operationId>/cte`                    | Operation | Non-recursive CTE count (excluding staged recursive wrappers and `VALUES`, outer-column, or parameter-backed `unnest`/`json_each`/`jsonb_array_elements` CTEs) exceeds shared and recursive-base dependencies across statements                                                                                                                                             |
| `<requestId>/<operationId>/identity`               | Operation | Query contains a redundant `SELECT a.* FROM (SELECT ...) AS a` identity wrapper                                                                                                                                                                                                                                                                                             |
| `<requestId>/<operationId>/binds`                  | Operation | SQL placeholder count disagrees with `paramCount` or exceeds the multi-statement bound across host inputs/pairs, dual fragments, bound args, globals, context slots, `@where` comparison filters, and SQLite typed-input (`t<N>_typeCode`) slots                                                                                                                            |
| `<requestId>/<operationId>/explain`                | Operation | Provided `explain` plan is malformed or scans an indexed action-specialized lookup table without an index condition or declared index matching a leading lookup column                                                                                                                                                                                                      |
| `<requestId>/<operationId>/leaf-fences`            | Operation | `--quality-gates` is enabled and a non-recursive-step, non-semi-join `SELECT` emits an optimization fence (`OFFSET 0` on PostgreSQL or `LIMIT -1` on SQLite)                                                                                                                                                                                                                |
| `<requestId>/<operationId>/wrapper-selects`        | Operation | `--quality-gates` is enabled and a query emits a `SELECT * FROM (<subquery>)` wrapper                                                                                                                                                                                                                                                                                       |
| `<requestId>/<operationId>/non-recursive-laterals` | Operation | `--quality-gates` is enabled and a `LATERAL` subquery appears outside a `WITH RECURSIVE` scope                                                                                                                                                                                                                                                                              |
| `<requestId>/<operationId>/redundant-predicates`   | Operation | `--quality-gates` is enabled and an AND-only `WHERE` clause repeats a `col = $param` equality (including one already in its single-branch subquery) or checks `IS NOT NULL` on a strictly compared column                                                                                                                                                                   |
| `<requestId>/<operationId>/exists-alias`           | Operation | `--quality-gates` is enabled and an `EXISTS` subquery projects an aliased column unused in its other clauses                                                                                                                                                                                                                                                                |
| `<requestId>/<operationId>/boolean-wrappers`       | Operation | An authorization or fully bound query uses an outer `SELECT DISTINCT 1 FROM (<subquery>)` without a one-row limit                                                                                                                                                                                                                                                           |
| `<requestId>/<operationId>/escape-strings`         | Operation | PostgreSQL SQL contains an `E'...'` literal without a backslash                                                                                                                                                                                                                                                                                                             |
| `<requestId>/<operationId>/max-subquery-depth`     | Operation | The deepest subquery exceeds `--max-subquery-depth`                                                                                                                                                                                                                                                                                                                         |
| `<requestId>/<operationId>/max-union-branches`     | Operation | `--quality-gates` and `--max-union-branches` are set and `unionBranchCount` exceeds the configured ceiling                                                                                                                                                                                                                                                                  |
| `<requestId>/<operationId>/repeated-table-refs`    | Operation | `--quality-gates` and `--max-repeated-table-refs` are set and `repeatedTableRefs` exceeds the configured ceiling                                                                                                                                                                                                                                                            |
| `<requestId>/<operationId>/sql-bytes`              | Operation | `--quality-gates` and `--max-sql-bytes` are set and `sqlBytes` exceeds the configured ceiling                                                                                                                                                                                                                                                                               |

## Proof fanout

```sh
verdict-conformance prove-fanout --worker "sdk=./worker --stdio" --dialect pg --level 2 --json
```

The default uses PostgreSQL and indexed tables for origins, edges, and shares. Use `--dialect sqlite` for SQLite or `--level 1` to supply ground facts instead of tables. Repeat `--worker` to check several workers.

The suite checks eight goals across four bundles. The 12-layer diamond has 4,096 routes to the same endpoint. The suite checks reachability, a missing endpoint, inherited and direct shares, and a denial that overrides a grant. Two chains of 16 and 96 edges loop back to the third vertex after the origin. Each includes 1,024 unrelated edges. Library callers can set `distractorEdges` to change that count. The last bundle checks mutual recursion over the diamond.

The worker must return a proof for each goal. The oracle verifies non-authorization proofs. For up to 100 distractors, the suite checks the denial against the oracle. At larger sizes it uses the known denial because the unrelated edges cannot affect the diamond. The direct share allows two steps and the 96-edge chain allows 193. The denied request and missing endpoint require false results with empty witnesses.

On PostgreSQL, each operation must include `EXPLAIN (ANALYZE, FORMAT JSON)` telemetry. The suite sums `Actual Rows` across plan nodes and fails above 5,000 rows per operation. Set `--max-actual-rows N` to change the limit. SQLite requires no plan telemetry.

Use `generateProveFanoutBundles({ dialect, level })` to inspect the inputs. `runProveFanout({ workers, dialect, level, maxActualRows })` returns step counts, PostgreSQL row counts, and issues keyed by worker, bundle, request, and operation.

## PostgreSQL fanout row-budget suite (`fanout`)

`verdict-conformance fanout` (and `runFanout` / `generateFanoutBundles` / `generateFanoutWorkloads`) verifies that PostgreSQL point checks and small-subtree enumerations avoid full-table fanout as dataset size grows. It requires PostgreSQL (`--dialect pg`, the default) and rejects gate flags and `--include-prove`.

- **Workloads (`generateFanoutWorkloads(rows = 5000)`):** Builds 4 indexed `@table` workloads parameterized by `--rows` (`rows`, default `5000`, minimum `5`): `folder-admin-point-check`, `folder-small-enumerate`, `group-popular-doc-point-check`, and `multi-branch-lineage-point-check`. Returns `{ bundle, expected }[]`, where `expected` holds closed-form `RequestResult[]` answers validated against `@useverdict/oracle` at `rows = 30`. `generateFanoutBundles(rows = 5000)` returns the corresponding `bundle` array.
- **Per-operation telemetry budget (`--max-actual-rows`):** Workers must return `telemetry.explain` from PostgreSQL `EXPLAIN (ANALYZE, FORMAT JSON)` on every operation. `runFanout` checks semantic parity against `@useverdict/oracle` through `rows = 100` and against the closed-form `expected` results above `100` rows, sums `Actual Rows` recursively across every plan node via `sumActualRows`, and fails (`fatal: true`) if any operation omits valid analyzed plans or exceeds `--max-actual-rows` (`maxActualRows`, default `50`).
- **Output:** Returns `{ rows, maxActualRows, actualRows, issues, fatal }`, where `actualRows` records the summed row count per `<worker>/<seed>/<requestId>/<operationId>`.

## Committed scenario corpus

`scenarios(dialect)` loads 19 committed `.vd` scenarios (38 dialect variants: `policy.vd` for `pg` and `policy.sqlite.vd` for `sqlite`, plus `scenario.json` per scenario) under `scenarios/`. `parseScenarioPolicy(text, fixture)` parses committed policies independently of any SDK compiler, preserves the original source in `renderedPolicyVd`, supports both `@profile("authorization")` and `@profile("general")` (including general-profile `fact` declarations that also head helper rules), binds wildcard `deny` heads against `allow` tuples for enumeration, and performs typed specialization for overloaded predicates using `sourceName`, `inputWildcards`, and typed `relation` metadata on `query`, `prove`, and context facts (`GroundFact.relation`).

## Frontend conformance (`frontend`) and stateful scripts (`scripts`)

Use `--blood-wasm PATH`, `--sql-oracle-wasm PATH` or `VERDICT_BLOOD_WASM` to select a local compiler. The pinned v0.0.7 release skips host-mode and verify cases. The summary lists skipped cases. Frontend workers receive `{ id, op: "frontend", policyVd, profile, hostMode, dialect, synthesizeUndeclaredFacts, ignoreDatabaseDirectives? }` and return `{ id, ok: true, accepted, describe?, errorMessage? }`. When `ignoreDatabaseDirectives` (optional boolean, default `false`) is `true`, managed mode accepts and ignores database directives instead of rejecting them. Comparison of `describe.dataInvariants` is currently strict, applying legacy-only normalization. The `--syntax-only-worker` flag restricts comparison to acceptance on syntax fixtures.

Script workers must return a proof certificate for each `prove` operation. Single-policy bundles include `renderedScriptVd` with labeled queries and the protected base program rendered under `#_program`. The structured operations specify the filter candidates and proof goals. Use `--allow-policy-swaps` to exercise protected-program replacement through structured steps (policy swaps preserve existing mutable rules), and `--allow-mutable-rules` (default `false`) to include mutable (non-protected) rules in generated scripts.

- **Frontend (`verdict-conformance frontend`):** Validates `.vd` frontend parsing, static checking, diagnostics, and `@profile("authorization")` / `@profile("general")` rules, including general-profile `fact` declarations that also head helper rules.
- **Stateful scripts (`verdict-conformance scripts`):** Generates deterministic v1 `ScriptBundle` workloads (`--seeds` defaults to `200`) with schema `{ version: 1, seed: string, steps: ScriptStep[], renderedScriptVd?: string }`, where each `ScriptStep` is `setPolicy` (`{ policy: SemanticBundle, mutableRules?: { rule: RuleAst, tags: string[] }[] }`, loading or replacing the host-protected base program rendered under `#_program` alongside optional mutable rules), `mutate` (`{ inserts, deletes }`, rejecting reserved `#_*` tags, with at most one tag per delete and tag-only deletes removing that tag's user ownership from mutable facts and rules), `letGlobal` (`{ name, value }`), or `evaluate` (`{ id, operations, contextFacts?, runtimeBindings? }`). Workers receive `{ "id": string, "scriptBundle": ScriptBundle }` over NDJSON `stdin` and return `{ "id": string, "ok": true, "requests": RequestResult[] }` containing evaluation step results only, compared against `@useverdict/oracle`.

## Workload generator and extended operations

`generateBundle` samples PostgreSQL physical schemas across `"uuid"`, `"bigint"` (homogeneous `text` entity identities with `bigint` `int` columns), `"text"`, and `"mixed"` `storageProfile` variants with B-tree `indexes` metadata, includes recursive lineage rules (`parent`, `has_ancestor`, `has_role`), and mixes pure positive Horn bundles with multi-literal disjunction chains. All generated and rendered `.vd` predicates enforce arity 1 through 3 (`renderPolicyVd` throws outside that range), and `mutatePolicyVd` adds `"zero-arity"`, `"excess-arity"`, and `"bigint-entity"` negative mutations.

Set `includeProve: true` on `GeneratorOptions` or `CampaignOptions` (or pass `--include-prove` to `level1` or `level2`, or `{ includeProve: true }` to `generateLevel1Bundle` / `generateLevel2Bundle`) to append deterministic positive and negative `prove` goals (`proof_0`, ...) per request covering direct and inherited `has_role`, shared `has_ancestor` premises, cyclic `reach` when present, and `blocked` facts that preferentially exercise deny overrides, and an unprovable `has_role` goal, without enabling paired dual-fragment `sql.exists` operations.

Set `extendedOperations: true` on `GeneratorOptions` (or pass `extendedOperations = true` to `campaignBundle` / `campaignLevel2Bundle`) to append recursive positive and negative `prove` goals alongside paired dual-fragment `sql.exists` operations across `correlated`/`semi-join` and `actor`/`resource` traversal modes:

- `compareCampaignResults` verifies `prove` certificates with `verifyProofWitness` (rejecting bare booleans) and accepts optional skips only for `"prove-unsupported"` on `prove` and `"paired-exists-unsupported"` on paired `sql.exists` (`isOptionalSkip`).
- `crossOperationMismatch` enforces cross-mode parity across all supported paired `sql.exists` operations.
- `composeExistsFragments` compiles dual `sql.exists` fragments into a single host-prefixed parameter array and validates both parameter offsets and emitted SQL placeholders.

## Programmatic API

All campaign runners, scenario loaders, SQL shape and EXPLAIN analyzers, gate evaluators, deterministic generators, extended-operation helpers, shrinkers, and NDJSON worker clients are exported from the package root:

```ts
import {
  Gates,
  analyzeExplain,
  analyzeSql,
  campaignBundle,
  campaignLevel2Bundle,
  compareCampaignResults,
  composeExistsFragments,
  generateBundle,
  generateFanoutBundles,
  generateLevel1Bundle,
  generateLevel2Bundle,
  parseScenarioPolicy,
  readBaseline,
  runFanout,
  runLevel1Campaign,
  runLevel2Campaign,
  runNegativeCampaign,
  runScenarios,
  scenarios,
  shrinkBundle,
  sumActualRows,
  validateTelemetry,
} from "@useverdict/conformance";

const summary = await runScenarios({
  dialect: "pg",
  workers: [
    {
      name: "go-pgx",
      executable: "./bin/drtworker",
      args: ["--stdio", "--adapter", "pgx"],
    },
  ],
  manifest: "./conformance-manifest.json",
  baseline: "./conformance-baseline.json",
  replayBaseline: true,
  requireTelemetry: true,
});

if (summary.fatal) {
  process.exitCode = 1;
}
```

Workers communicate over `stdin`/`stdout` using the line-delimited JSON `WorkerRequest` (`{ "id": string, "bundle": SemanticBundle }` or `{ "id": string, "scriptBundle": ScriptBundle }`) and `WorkerResponse` (`{ "id": string, "ok": true, "requests": RequestResult[] }`, containing evaluation step results only for `scriptBundle` requests) wire types exported by [`@useverdict/oracle`](../oracle/README.md). Batch ahead-of-time codegen workers (`--aot-worker`) read line-delimited JSON `{ "id": string, "bundle": SemanticBundle }` envelopes from `stdin` until EOF and write `[{ "mode": "specialized" | "shared", "responses": WorkerResponse[] }]` to `stdout`.

## License

Licensed under Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Data invariants

```sh
verdict-conformance invariants --worker "oracle=verdict-oracle --stdio" --dialect sqlite --out-dir failures
```

The campaign runs a showcase and 50 seeded sessions per level by default. Use `--level 1` for ground facts or `--level 2` for mapped tables. The default dialect is `pg`. Set `--seeds` and `--seed-prefix` to repeat a run. Repeat `--worker` to check multiple targets.

Proof coverage is on by default. Workers may return `prove-unsupported` unless you set `--strict`. The campaign checks exact results when invariants hold and well-typed results when data violates an active invariant. Each session repeats queries with empty context to detect stale plan reuse. Use `--json` for compact output and `--out-dir` to save minimized worker requests.

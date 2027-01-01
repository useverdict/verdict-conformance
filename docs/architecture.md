# Conformance architecture

This document describes how Verdict partitions conformance verification across three non-overlapping loops, generates typed `SemanticBundle` workloads, gates optional SDK capabilities, manages persistent workers, and shrinks failing cases. For the high-level verification model and proven-vs-tested boundary, see the [root README](../README.md) and [`lean/verdict-spec/README.md`](../lean/verdict-spec/README.md).

## Three-loop verification topology

Because equivalence across the three reference evaluators is transitive once established, Verdict separates native-oracle certification from day-to-day SDK pull request checks:

| Loop                           | Where it runs                                                                | Reference evaluator(s)                                      | Targets under test                                                           | Cadence                                                            |
| ------------------------------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **Oracle Triad certification** | `useverdict/verdict-conformance` (`pnpm fuzz:triad`)                         | Lean 4 `verdict-spec`, 64-bit Soufflé, `@useverdict/oracle` | Reference evaluators and workload generator                                  | Pull requests and nightly soak runs before any npm package release |
| **Portable SDK gates**         | `useverdict/verdict` and `useverdict/verdict-go` (`@useverdict/conformance`) | In-process `@useverdict/oracle`                             | Co-located candidate TypeScript and Go workers                               | Smoke pass on pull requests; full pass on merges to `main`         |
| **Released-SDK Lean audits**   | `useverdict/verdict-conformance` (`pnpm fuzz:level1`, `pnpm fuzz:level2`)    | Lean 4 `verdict-spec`                                       | Pinned published Go and TypeScript SDK releases (`runners/go`, `runners/ts`) | Generator/spec pull requests and nightly soak runs                 |

Packaging the workload generator, shrinker, negative mutator, and bundled regression fixtures in [`@useverdict/conformance`](../packages/conformance/README.md) with [`@useverdict/oracle`](../packages/oracle/README.md) as its sole runtime dependency lets SDK repositories run deterministic differential fuzzing in Node.js without installing Lean 4 or Soufflé or cloning this repository at an unpinned branch.

## `SemanticBundle` representation

To exercise query planning, optimization passes, and physical SQL lowering directly, the generator in `packages/conformance/` builds a valid, typed `SemanticBundle` AST first and projects it into each target's native input format:

- **Independent reference oracles (`lean/verdict-spec`, `@useverdict/oracle`, `runners/souffle`):** Evaluate the structured `SemanticBundle` directly (with `runners/souffle` translating the AST into `.dl` and `.facts` files), keeping `.vd` parsing out of Lean 4.
- **Production compilers (`runners/go`, `runners/ts`):** Receive the deterministically rendered `.vd` policy string (`renderedPolicyVd`), materialize PostgreSQL or SQLite tables from the bundle's raw rows, and run the public SDK APIs on real databases.

Each `SemanticBundle` defines:

1. **Declarations:** Entity types, predicates (arity 1 through 3), runtime `$globals`, constants, and (in Level 2) physical `@table` and `@where` mappings with optional B-tree `indexes` metadata.
2. **Rules:** Helper rules, `allow` rules, and `deny` rules exercising joins, linear and mutual recursion, cross-component recursion, recursive lineage (`parent`, `has_ancestor`, `has_role`), pure positive Horn bundles, multi-literal disjunction chains, `fact_only` negation, and scalar comparisons. In general-profile bundles, declared `fact` predicates may also head helper rules.
3. **Data:** Direct ground facts (Level 1) or physical table rows containing nullable columns, `NULL` values, duplicate rows, and PostgreSQL `uuid`, `bigint` (homogeneous `text` entity identities with `bigint` `int` columns), `text`, or `mixed` storage profiles (Level 2).
4. **Sequential requests (`requests[]`):** Multiple requests executed in sequence on the **same** compiled client instance to verify cold-to-hot parameter cache rebinding and cross-type string collisions (`User:same`, `Document:same`, `"same"`), plus opt-in `includeProve` (`--include-prove` on `level1`/`level2` for fuzzed `prove` goals) and `extendedOperations` (`prove` goals and paired dual-fragment `sql.exists` modes).

## `ScriptBundle` representation

To verify stateful sessions across policy changes, fact mutations, and runtime global updates, the harness defines a v1 `ScriptBundle` workload format:

```ts
type ScriptBundle = {
  version: 1;
  seed: string;
  steps: ScriptStep[];
  renderedScriptVd?: string;
};
```

Each `ScriptStep` is one of four sequential actions:

| Step `kind` | Payload fields                                                                   | Semantics                                                                                                                                                                                                                                                                              |
| ----------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setPolicy` | `{ policy: SemanticBundle, mutableRules?: { rule: RuleAst, tags: string[] }[] }` | Loads or replaces the active host-protected base program from `policy` (rendered under `@tag(#_program)` in `renderedScriptVd`), optionally adding mutable (non-protected) `mutableRules` (rejecting reserved `#_*` tags), while preserving existing mutable rules across policy swaps |
| `mutate`    | `{ inserts, deletes }`                                                           | Applies insertions and deletions (rejecting reserved `#_*` tags; at most one tag per delete; tag-only deletes remove that tag's user ownership from mutable facts and rules without removing host-protected base assertions) to the current script state                               |
| `letGlobal` | `{ name, value }`                                                                | Sets or updates a script-level runtime global binding for subsequent evaluations                                                                                                                                                                                                       |
| `evaluate`  | `{ id, operations, contextFacts?, runtimeBindings? }`                            | Evaluates `operations` against the current policy, mutated state, and merged global/request bindings, emitting one `RequestResult`                                                                                                                                                     |

Over the NDJSON worker protocol (`stdin`/`stdout`), script requests use `{ "id": string, "scriptBundle": ScriptBundle }`. Workers respond with `{ "id": string, "ok": true, "requests": RequestResult[] }` containing evaluation step results only, in the order the `evaluate` steps appear in `steps`. Non-evaluation steps (`setPolicy`, `mutate`, `letGlobal`) update state without adding entries to `requests`.

## Fuzzing campaigns

### Oracle Triad (`pnpm fuzz:triad`)

Compares Lean, Soufflé, and the dependency-free TypeScript oracle on generated deductive, physical, and committed scenario workloads (19 scenarios, 38 PostgreSQL and SQLite dialect variants). Any disagreement fails verification. The Triad generator enables mutual recursion, logical `timestamptz`, derived negation, and `extendedOperations` (`prove` proof-witness goals and paired dual-fragment `sql.exists` modes across `correlated`/`semi-join` and `actor`/`resource` traversals); SDK campaigns can add deterministic proof goals with `--include-prove` and restrict generation to the common supported language surface. Level 2 additionally exercises physical PostgreSQL `timestamptz:s` and `timestamptz:ms` columns mapped to logical integers.

### Level 1: Pure deductive logic (`pnpm fuzz:level1`)

The Level 1 campaign isolates the core logic compiler without nullable physical-table noise:

- Generates cycles, multi-hop joins, recursion, `fact_only` negation, `deny` overrides, and scalar comparisons.
- Evaluates each bundle on the executable Lean 4 specification to obtain expected results.
- Runs the same bundle on Go (canonical 1:1 `NOT NULL` PostgreSQL tables across Dynamic and batched `verdict-gen` AOT) and TypeScript (`@useverdict/sqlite` split fact store and 1:1 PostgreSQL), checking every result against Lean.

### Level 2: Physical SQL and host execution (`pnpm fuzz:level2`)

The Level 2 campaign exercises the boundary between Verdict's deductive logic and three-valued physical SQL:

- Builds multi-`@table` unions, a roughly 50/50 mix of pure table-backed seeds and `@table` + `@context` unions (preserving both static SQL inlining and `@context` union/rejection coverage), `@where(...)` filters (`== null`, `!= null`, comparisons, `and`/`or`), `NULL` cells in nullable columns, duplicate physical rows, PostgreSQL `uuid`, `bigint` (homogeneous `text` entity identities with `bigint` `int` columns), `text`, and `mixed` storage profiles with B-tree `indexes` metadata, `timestamptz` columns, and signed 64-bit integer extremes.
- Executes each generated schema through Go (`pgx`, `database/sql`, `verdict-gen` `specialized` and `shared` AOT modes, and `sqlgen.InlineSQL`) and TypeScript (`@useverdict/postgres` mapped and `@useverdict/sqlite` mapped), comparing the database results against Lean.

### Bundled SQL scenarios and structural gates

`verdict-conformance scenarios` executes a bundled corpus of 19 committed `.vd` scenarios (38 dialect variants under `packages/conformance/scenarios/`, with `policy.vd`, `policy.sqlite.vd`, and `scenario.json` per scenario) in strict gate mode. An independent parser (`parseScenarioPolicy`) lowers committed `.vd` policies without importing any SDK compiler, retains the original source verbatim in `renderedPolicyVd`, supports both `@profile("authorization")` and `@profile("general")`, binds wildcard `deny` heads against `allow` tuples for enumeration, and performs typed specialization for overloaded predicates using `sourceName`, `inputWildcards`, and typed `relation` metadata on `query`, `prove`, and context facts (`GroundFact.relation`). All 38 dialect variants are cross-checked across Lean 4, Soufflé, and `@useverdict/oracle`. Strict gate mode also activates on `level1` and `level2` (and repository `fuzz:level1` / `fuzz:level2` runs) whenever `--quality-gates`, `--baseline`, `--manifest`, or `--require-telemetry` is passed.

In gate mode, `Gates` validates optional or required per-operation SQL telemetry (`sql`, `paramCount`, optional `explain`, accepting `{ sql: [], paramCount: 0 }` for static zero-query decisions), verifies `prove` witnesses via `compareCampaignResults`, parses emitted SQL into a dialect-specific CST (`pg` or `sqlite`, selectable via `--dialect` on `level1`, `level2`, and `scenarios`), evaluates structural checks (`parse`, `native`, `recursion`, `cte`, `identity`, `binds`, `explain`), optionally enforces SQL quality gates (`--quality-gates` / `qualityGates: true`) for zero-tolerance hygiene checks (`leaf-fences`, `wrapper-selects`, `non-recursive-laterals`, `redundant-predicates`, `exists-alias`) plus `boolean-wrappers` and PostgreSQL `escape-strings`, with configurable `ShapeVector` ceilings (`maxUnionBranches`, `maxRepeatedTableRefs`, `maxSqlBytes`, `maxSubqueryDepth`), compares shape vectors across targets, and enforces known-failure baselines against `conformance-baseline.json` with target skip budgets and optional `minVerifiedInlineOperations` floors from `conformance-manifest.json`. By default, `--baseline` validates the entire baseline file up front and checks both directions (new failures and stale baseline entries) only for evaluated `(target, seed)` pairs. Passing `--replay-baseline` (`replayBaseline?: boolean`, which requires `--baseline`) expands both ordinary and AOT seed sets in `level1` and `level2` (including internal `fuzz:level1` and `fuzz:level2` scripts) with scoped baseline seeds and requires every scoped baseline entry to be observed at completion; `scenarios` accepts `--replay-baseline` for strict completion only, and CI enables `--replay-baseline` on `main` only. When telemetry is optional and absent (as on stock pinned SDK workers), gate mode runs semantic parity, skip-budget, and baseline checks only. `explain` checks apply only to observed scans on action-specialized bound columns leading a declared B-tree index (allowing planner-pruned tables), `native` exempts outer literal-tagged `filter` result serialization casts, `BaselineEntry.message` pins `error/*` baseline entries to the exact first diagnostic line, `TargetManifest.skipMessages` restricts `skipCodes` to exact error messages, and `"mixed-storage-authorized-ids"` skips apply only to `sql.enumerate`.

When a worker error matches a baseline entry, `Gates.evaluate` returns `"baselined"` rather than `"failed"`: repository Level 1 summaries count those outcomes under `scores[engine].baselined`, while Level 2 and `@useverdict/conformance` campaigns report them under `scores[target].skipped` without consuming the target's manifest skip budget. Against the pinned 0.3.1 SDK releases, `conformance-baseline.json` holds 34 TypeScript entries (31 PostgreSQL `nonlinear-recursion` entries across 23 direct parity and 8 `level1`/`level2-pg` smoke seeds, plus 3 scenario entries: `nested-folders` on `pg` for `nonlinear-recursion`, and `blocked-tasks` on `pg` and `sqlite` for unsupported derived-predicate negation), with zero Go baseline entries and zero `bigint` skips, while `conformance-manifest.json` allows 1 optional `prove-unsupported` skip per scenario target (`go-pgx`, `postgres-mapped`, `sqlite-mapped`). Both the TypeScript and Lean validators reject invalid physical column-type and entity-cell mappings. For the full telemetry payload contract, manifest schema, and check-ID table, see [`@useverdict/conformance`](../packages/conformance/README.md).

### PostgreSQL fanout row-budget checks

`verdict-conformance fanout` (`runFanout`, `generateFanoutBundles`, and `generateFanoutWorkloads`) runs 4 indexed PostgreSQL `@table` workloads (`folder-admin-point-check`, `folder-small-enumerate`, `group-popular-doc-point-check`, and `multi-branch-lineage-point-check`) scaled to `--rows` (`rows`, default `5000`, minimum `5`). `generateFanoutWorkloads(rows = 5000)` returns `{ bundle, expected }[]` with closed-form `RequestResult[]` answers verified against `@useverdict/oracle` at `30` rows. Workers must supply `EXPLAIN (ANALYZE, FORMAT JSON)` telemetry on every operation; `runFanout` checks semantic parity via `compareCampaignResults` (using `@useverdict/oracle` through `100` rows and the closed-form `expected` results above `100` rows), sums `Actual Rows` across every plan node via `sumActualRows`, and fails when any operation exceeds `--max-actual-rows` (`maxActualRows`, default `50`) or omits valid analyzed plans.

### Frontend conformance (`frontend`)

`verdict-conformance frontend` tests `.vd` frontend parsing, static validation, diagnostics, host modes, and `@profile("authorization")` / `@profile("general")` semantics—including general-profile `fact` declarations that also head helper rules—against the reference oracle over the `{ id, op: "frontend", policyVd, profile, hostMode, dialect, synthesizeUndeclaredFacts, ignoreDatabaseDirectives? }` worker contract. Setting the optional `ignoreDatabaseDirectives` boolean to `true` instructs managed mode to accept and ignore database directives instead of rejecting them by default. Comparison of `describe.dataInvariants` is currently strict with legacy-only normalization.

### Stateful scripts (`scripts`)

`verdict-conformance scripts` (`--seeds` default `200`) generates deterministic `ScriptBundle` workloads and executes them over the `{ id, scriptBundle }` worker contract, checking every `evaluate` step's `RequestResult` against `@useverdict/oracle` (and Lean 4 `VerdictSpec/Script.lean` in repository audits). `--allow-policy-swaps` exercises protected-program replacement (preserving existing mutable rules), and `--allow-mutable-rules` (default `false`) enables mutable (non-protected) rules via `setPolicy.mutableRules` (rendered alongside the `#_program` base program while reserving `#_*` tags on mutations and delete selectors).

### Negative fuzzing (`pnpm fuzz:negative`)

The negative campaign sends malformed `.vd` policies (including `zero-arity`, `excess-arity`, and `bigint-entity` declarations) and invalid host-SQL templates to the Go and TypeScript workers (`--negative-stdio`). Both parsers and validators must return structured error diagnostics without panicking, crashing, or hanging.

## Intra-engine consistency checks

On every Level 1 and Level 2 bundle, each SQL target must match Lean and stay internally consistent across every public evaluation mode:

- **Cross-operation parity:** Over the candidate domain in each request, `authorize`, `enumerate`, `filter` (preserving input order and duplicate multiplicity), `sql.exists` / `is_authorized`, and `sql.enumerate` / `authorized_ids` must identify the exact same set of authorized resources.
- **Proof witnesses and paired `sql.exists` parity:** When `extendedOperations` is enabled, `prove` operations require a verifiable `ProofWitness` checked via `verifyProofWitness` (bare booleans fail, and only `"prove-unsupported"` is accepted as an opt-in skip). Supported paired `sql.exists` modes (`correlated`/`semi-join`, `actor`/`resource`) must agree with each other and with the oracle (accepting only `"paired-exists-unsupported"` as an opt-in skip).
- **Hot-cache rebinding:** Reusing one compiled client across all `requests[]` in a bundle verifies that parameter slots never leak values between calls or conflate identical raw strings across different entity types.
- **Dynamic vs. AOT vs. inlined SQL:** In Go, dynamic client calls, `verdict-gen` (`specialized` and `shared`), and `sqlgen.InlineSQL` must return identical results on every tested bundle.

## Capability gating

Go and TypeScript SDKs don't always ship optional features on the same release cadence. Each generated bundle declares explicit capability tags so the harness matches workloads to what a pinned SDK release supports:

| Capability tag       | Scope                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `core-deductive`     | Pure deductive logic (Level 1) without nullable physical-table mappings                             |
| `core-mapped-pg`     | Physical PostgreSQL `@table` and `@where` mappings (Level 2)                                        |
| `core-mapped-sqlite` | Physical SQLite `@table` and `@where` mappings (Level 2)                                            |
| `pg-stdsql`          | Go PostgreSQL execution through the standard library `database/sql` driver                          |
| `aot-specialized`    | Ahead-of-time SQL generation via `verdict-gen` in `specialized` mode                                |
| `aot-shared`         | Ahead-of-time SQL generation via `verdict-gen` in `shared` mode                                     |
| `sql-inline`         | Host SQL inlining via `sqlgen.InlineSQL`                                                            |
| `correlated`         | Correlated host-SQL operations (`sql.exists` / `is_authorized`, `sql.enumerate` / `authorized_ids`) |
| `timestamptz`        | `timestamptz` column mappings and timestamp comparisons                                             |
| `int64-full`         | Full signed 64-bit integer range, including 64-bit extremes                                         |

Rather than restricting the generator to the lowest common denominator, each target worker advertises the capabilities supported by its pinned SDK release. Unsupported bundles are recorded explicitly as capability skips (`UNSUPPORTED_BUNDLE`), while every supported bundle is asserted strictly.

## Persistent worker pool

To run thousands of randomized database schemas with minimal per-seed process startup and zero schema lock contention, `packages/conformance/` and `harness/fuzzer/` drive persistent worker pools over line-delimited JSON (`NDJSON`) on `stdin`/`stdout`.

In this repository's released-SDK campaigns, each worker slot owns a persistent `verdict-spec --stdio` process alongside the selected Go and TypeScript SDK workers (`runners/go` and `runners/ts`), using isolated scratch PostgreSQL schemas and in-memory SQLite instances. Triad worker slots evaluate `@useverdict/oracle` in-process, maintain a pool of `verdict-spec --stdio` processes, and batch Soufflé invocations. In SDK repositories, `verdict-conformance` evaluates `@useverdict/oracle` in-process and drives each repository's co-located worker over the same NDJSON protocol. For Go AOT coverage, `verdict-gen` compilation is amortized across batches of generated policies rather than invoking `go build` per seed.

## Automatic delta-debugging shrinker

On any discrepancy or unexpected error, `packages/conformance/src/shrinker.ts` reduces the failing `SemanticBundle` to a minimal reproducer through a deterministic pipeline:

1. Isolate the failing request and operation within `requests[]`.
2. Prune unused rules and declarations while preserving the failure.
3. Binary-search physical table rows and `@context` facts to remove irrelevant data.
4. Re-verify the minimized fixture against the active reference evaluator (Lean 4 `verdict-spec --stdio` in repository audits, or `@useverdict/oracle` in standalone `verdict-conformance` runs) before writing the reproducer JSON.

### SQL inlining operation support

The Go inline worker executes `sql.exists` and `sql.enumerate` through `sqlgen.InlineSQL`. When the compiler reports a documented static capability limit, the worker returns `{ "kind": "unsupported", "reason": "..." }` for that operation and continues the request.

| Reason                         | Capability limit                                                                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `context-relation`             | A reachable `@context` relation requires request facts that static SQL generation cannot supply.                       |
| `mixed-storage-authorized-ids` | `verdict.authorized_ids` requires a bare resource type whose reachable mappings have a single PostgreSQL storage type. |

The reference oracles always produce semantic results. The campaign verifies every supported operation, including cross-operation parity, and fails on any unexpected diagnostic or discrepancy. The Level 2 scorecard reports fully verified bundles, partially verified bundles, verified inline operations, and unsupported operation counts grouped by reason. Bundle-level capability skips remain separate.

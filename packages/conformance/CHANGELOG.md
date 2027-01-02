# @useverdict/conformance

## 0.8.0

### Minor Changes

- 5f75711: Validate and evaluate data invariants, verify assumption-backed proof witnesses, and run the `invariants` campaign against satisfying and stale data.

### Patch Changes

- Updated dependencies [5f75711]
  - @useverdict/oracle@0.4.0

## 0.7.0

### Minor Changes

- c575c3c: Add stateful `ScriptBundle` evaluation and frontend/script conformance suites:
  - **Stateful `ScriptBundle` schema and worker protocol:** `@useverdict/oracle` validates and evaluates v1 `ScriptBundle` payloads (`{ version: 1, seed, steps, renderedScriptVd? }`) with `setPolicy` (`{ policy: SemanticBundle }`), `mutate` (`{ inserts, deletes }`), `letGlobal` (`{ name, value }`), and `evaluate` (`{ id, operations, contextFacts?, runtimeBindings? }`) steps. The `--stdio` worker accepts `{ id, scriptBundle }` requests and returns `{ id, ok: true, requests: RequestResult[] }` containing evaluation step results only.
  - **General-profile helper heads:** Declared `fact` predicates in general-profile bundles may also head helper rules.
  - **Frontend and script conformance CLI commands:** `@useverdict/conformance` adds `verdict-conformance frontend` for `.vd` frontend and language conformance checks and `verdict-conformance scripts` (`--seeds` default `200`) for stateful multi-step `ScriptBundle` differential testing against `@useverdict/oracle`.

### Patch Changes

- Updated dependencies [c575c3c]
  - @useverdict/oracle@0.3.0

## 0.6.0

### Minor Changes

- 4463a8a: Use `--sql-oracle blood` to check that a worker stays within Blood’s plan counts and scans each physical table at most as often as Blood. A bare single-table `SELECT *` CTE counts as a direct scan at each reference unless it is `MATERIALIZED`. Use `blood-strict` for exact plan and normalized SQL comparisons.

  Updates the bundled Blood release manifest to `v0.0.7`. Select a different release with `--sql-oracle-release PATH` or `VERDICT_BLOOD_RELEASE` to verify and cache its WebAssembly binary. Install `@useverdict/oracle` version `^0.2.0` alongside conformance as a peer dependency.

## 0.5.0

### Minor Changes

- db5d69f: Add an opt-in Blood WASM SQL oracle (`--sql-oracle blood` for plan-shape checks and `--sql-oracle blood-strict` for both plan-shape and normalized-CST checks, with `--sql-oracle-wasm <path>` and `VERDICT_BLOOD_WASM` overrides plus corresponding `GateOptions` fields) to `level2` and `scenarios` for PostgreSQL and SQLite mapped set operations with SQL telemetry. Ships pinned release metadata only for `useverdict/verdict-blood` `v0.0.4` (`565e436df5f5b522eb97a51d2bc65efa2fb56080`) with no new runtime dependencies, downloading and SHA-256-verifying both the release archive and extracted `verdict.wasm` on demand into an atomic local cache (`blood/v0.0.4/verdict.wasm`). `blood` emits `<request>/<operation>/sql-oracle/plan-shape` while ignoring `normalized-cst` baseline entries, `blood-strict` emits both `plan-shape` and `normalized-cst`, and both modes skip `prove`, `filter`, and unsupported operations while preserving compatibility with existing baselines.

## 0.4.0

### Minor Changes

- c59ef3f: Add `prove-fanout` to check proof witnesses on PostgreSQL and SQLite and enforce a PostgreSQL row budget. Extend optional SQL quality checks to catch boolean wrappers and unnecessary escape strings and limit subquery depth.

## 0.3.0

### Minor Changes

- 935a182: Add opt-in SQL quality gates, fuzzed `prove` goal generation, and a PostgreSQL fanout row-budget suite.
  - **SQL quality gates (`--quality-gates`):** Extend `ShapeVector` and `Gates` with zero-tolerance checks (`leaf-fences`, `wrapper-selects`, `non-recursive-laterals`, `redundant-predicates`, `exists-alias`) and optional ceilings (`--max-union-branches`, `--max-repeated-table-refs`, `--max-sql-bytes`) on `level1`, `level2`, and `scenarios`.
  - **Fuzzed `prove` goals (`--include-prove`):** Add `includeProve` to `GeneratorOptions`, `CampaignOptions`, `campaignBundle`, `campaignLevel2Bundle`, `generateLevel1Bundle`, and `generateLevel2Bundle` to append deterministic positive and negative `prove` goals in `level1` and `level2` campaigns.
  - **PostgreSQL fanout suite (`fanout`):** Add `verdict-conformance fanout`, `generateFanoutBundles(rows = 5000)` (minimum `5`), `runFanout`, and `sumActualRows` to verify oracle parity and enforce a per-operation `Actual Rows` telemetry budget (`--max-actual-rows`, default `50`) from PostgreSQL `EXPLAIN (ANALYZE, FORMAT JSON)` plans.

## 0.2.1

### Patch Changes

- 5e2a3b2: Scope default `--baseline` enforcement to evaluated `(target, seed)` pairs and add opt-in `--replay-baseline` (`replayBaseline?: boolean`) for full baseline replay.
  - **Default `--baseline`:** Validates the entire baseline file up front, then checks both new failures and stale baseline entries for evaluated `(target, seed)` pairs without expanding the requested seed set or failing on unevaluated entries.
  - **Opt-in `--replay-baseline`:** Requires `--baseline`; expands ordinary and AOT seed sets in `level1` and `level2` to include scoped baseline seeds and requires every scoped baseline entry to be observed at completion. `scenarios` accepts `--replay-baseline` to enforce strict completion of all scoped baseline entries.

## 0.2.0

### Minor Changes

- 2e6d461: Added SQL telemetry validation, policy-derived SQL and EXPLAIN structural gates, known-failure baselines, a bundled 19-scenario suite, PostgreSQL storage profiles, opt-in extended operations, and stricter `.vd` arity and mapping checks.

  ### Bundled scenarios and strict gate CLI
  - Added the `verdict-conformance scenarios` command and `scenarios(dialect)` / `parseScenarioPolicy(text, fixture)` / `runScenarios(options)` APIs backed by 19 committed `.vd` scenarios (38 dialect variants across `pg` and `sqlite`), supporting both `@profile("authorization")` and `@profile("general")` with independent parsing, wildcard `deny` binding against `allow` tuples for enumeration, and typed specialization for overloaded predicates (`sourceName`, `inputWildcards`, and typed `relation` metadata on `query`, `prove`, and context facts).
  - Added `--dialect pg|sqlite` to `level1` (alongside `level2` and `scenarios`), and added `--baseline`, `--manifest`, and `--require-telemetry` flags to `level1`, `level2`, and `scenarios` (rejected on `negative` and `reproducers`).
  - `scenarios` always runs in strict gate mode; `level1` and `level2` enter strict gate mode when any gate flag is set and preserve legacy behavior otherwise.

  ### SQL telemetry, structural gates, and known-failure baselines
  - Added telemetry validation (`Telemetry`, `validateTelemetry`, `BundleWorker` `requireTelemetry`), accepting `{ sql: [], paramCount: 0 }` for static zero-query decisions.
  - Added dialect-aware SQL parsing (`parseSql`), shape analysis (`analyzeSql`, `diffShapeVectors`), and EXPLAIN plan verification (`analyzeExplain`) to enforce policy-derived invariants on recursion, non-recursive CTE counts, native column usage (no text casts or JSON boxing on homogeneous schemas, exempting outer literal-tagged `filter` result serialization casts), bind parameter counts, and index-scan usage on action-specialized bound indexed lookups.
  - Added target manifests (`TargetManifest`) to declare dialects, capabilities, scoped skip budgets (`skipCodes`, `skipMessages`, `skipReasons`), and minimum inline-SQL verification floors (`minVerifiedInlineOperations`).
  - Added exact known-failure baseline enforcement with automatic seed replay (`Gates`, `readBaseline`, `replaySeeds`, `BaselineEntry`), reporting matched failures as `"baselined"`.

  ### Generator profiles, extended operations, and arity checks
  - Added `storageProfile` (`"uuid" | "bigint" | "text" | "mixed"`) to `GeneratorOptions` so `generateBundle` samples realistic PostgreSQL column types with B-tree `indexes` metadata, recursive lineage rules (`parent`, `has_ancestor`, `has_role`), and both pure positive Horn and disjunction chains.
  - Added opt-in `extendedOperations` (default `false`) to `GeneratorOptions`, `campaignBundle`, and `campaignLevel2Bundle` to generate `prove` goals and paired dual-fragment `sql.exists` operations across `correlated`/`semi-join` and `actor`/`resource` traversal modes.
  - Added `compareCampaignResults`, `isOptionalSkip`, and `composeExistsFragments`, and updated Level 1 and Level 2 assessment to verify `prove` witnesses with `verifyProofWitness`, check paired `sql.exists` cross-mode parity, and accept optional skips only for `"prove-unsupported"` and `"paired-exists-unsupported"`.
  - Restricted `.vd` predicates in `renderPolicyVd` to arity 1 through 3, and added `"zero-arity"`, `"excess-arity"`, and `"bigint-entity"` mutations to `mutatePolicyVd`.

  ### Migration

  `GeneratorOptions.allowNullaryPredicates` has been removed because `.vd` predicate declarations now require arity 1 through 3.
  1. If you pass `allowNullaryPredicates` to `generateBundle`, remove that property from your options object.
  2. If you need to test rejection of nullary or excess-arity declarations, use `generateNegativeCase` or `mutatePolicyVd` (`"zero-arity"` and `"excess-arity"`).

### Patch Changes

- Updated dependencies [2e6d461]
  - @useverdict/oracle@0.2.0

## 0.1.1

### Patch Changes

- 5d83716: Graduated the five TypeScript 0.3.0 regression signatures to fatal checks and bundled their six minimized reproducer fixtures into `verdict-conformance reproducers --suite ts`.
- 5f3cf91: Sampled `@context` declarations on roughly half of generated Level 2 (`physical-sql`) seeds instead of enabling `acceptContext: true` unconditionally on `direct`, and added an optional `allowContext` override on `GeneratorOptions`. Level 1 (`deductive`) continues to enable `@context` by default unless `allowContext: false` is passed.

## 0.1.0

### Minor Changes

- Initial release of the portable Verdict conformance runner, `SemanticBundle` workload generator, delta-debugging shrinker, negative policy mutator, bundled regression fixtures, and `verdict-conformance` CLI powered by `@useverdict/oracle`.

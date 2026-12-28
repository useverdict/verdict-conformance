---
"@useverdict/conformance": minor
---

Added SQL telemetry validation, policy-derived SQL and EXPLAIN structural gates, known-failure baselines, a bundled 19-scenario suite, PostgreSQL storage profiles, opt-in extended operations, and stricter `.vd` arity and mapping checks.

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

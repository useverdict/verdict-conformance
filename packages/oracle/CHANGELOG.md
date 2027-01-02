# @useverdict/oracle

## 0.4.0

### Minor Changes

- 5f75711: Validate and evaluate data invariants, verify assumption-backed proof witnesses, and run the `invariants` campaign against satisfying and stale data.

## 0.3.0

### Minor Changes

- c575c3c: Add stateful `ScriptBundle` evaluation and frontend/script conformance suites:
  - **Stateful `ScriptBundle` schema and worker protocol:** `@useverdict/oracle` validates and evaluates v1 `ScriptBundle` payloads (`{ version: 1, seed, steps, renderedScriptVd? }`) with `setPolicy` (`{ policy: SemanticBundle }`), `mutate` (`{ inserts, deletes }`), `letGlobal` (`{ name, value }`), and `evaluate` (`{ id, operations, contextFacts?, runtimeBindings? }`) steps. The `--stdio` worker accepts `{ id, scriptBundle }` requests and returns `{ id, ok: true, requests: RequestResult[] }` containing evaluation step results only.
  - **General-profile helper heads:** Declared `fact` predicates in general-profile bundles may also head helper rules.
  - **Frontend and script conformance CLI commands:** `@useverdict/conformance` adds `verdict-conformance frontend` for `.vd` frontend and language conformance checks and `verdict-conformance scripts` (`--seeds` default `200`) for stateful multi-step `ScriptBundle` differential testing against `@useverdict/oracle`.

## 0.2.0

### Minor Changes

- 2e6d461: Added positive proof-witness verification, paired `sql.exists` evaluation, and physical table B-tree index metadata.
  - Added `ProveOperation`, `ProofWitness`, and `verifyProofWitness(bundle, request, goal, witness)`. `evaluateBundle` evaluates `prove` goals against the stratified closure, and `verifyProofWitness` replays ordered positive derivation steps against base facts, context facts, and positive rule branches (mirroring the Lean 4 `checkWitness_sound` and `witness_soundness` theorems).
  - Extended `sql.exists` in `BundleOperation` with optional paired and dual-fragment fields (`pairs`, `fragments`, `mode`, `traversal`, `actorColumn`, `resourceColumn`) that evaluate to canonical `[actor, resource, ...bools]` tuples and are validated by `validateSemanticBundle`.
  - Added optional B-tree `indexes` metadata on `SemanticBundle.physicalTables`, validated against each table's declared columns in `validateSemanticBundle`.
  - Updated `validateSemanticBundle` to reject invalid physical column-type and entity-cell mappings (entity and `string` terms require `text`, `varchar`, or `uuid` columns; `int` terms require `integer`, `bigint`, `timestamptz:s`, or `timestamptz:ms`; non-null entity cells must be `string` or `identity`).
  - Added optional `sourceName` and `inputWildcards` metadata on `SemanticBundle.declarations.predicates` and typed `relation` metadata on `GroundFact` (used by `prove` and context facts) and `query` operations for typed specialization of overloaded `.vd` predicates, and allowed non-3-ary `allow`/`deny` declarations for `@profile("general")` bundles.

## 0.1.0

### Minor Changes

- Initial release of the standalone, zero-compiler-dependency Verdict `SemanticBundle` v1 validator, stratified reference evaluator, and NDJSON `--stdio` worker.

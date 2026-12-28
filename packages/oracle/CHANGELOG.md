# @useverdict/oracle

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

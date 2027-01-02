# `lean/verdict-spec`

Machine-checked Lean 4 specification and executable reference oracle for Verdict's core deductive semantics and nullable physical table projection.

## Formalized scope and boundary

`VerdictSpec` formalizes Verdict's core semantics and compiles this proved specification directly into an executable binary (`verdict-spec --stdio`). Every theorem in [`VerdictSpec/Proofs.lean`](VerdictSpec/Proofs.lean) is checked by Lean's kernel across all valid policies, rule sets, and table inputs under `lake build`, with zero `sorry`, zero `admit`, and zero custom axioms.

The specification covers core deductive evaluation over finite facts, rules (including general-profile `fact` declarations that also head helper rules), stratified negation, scalar comparisons, and runtime bindings, alongside `@where` filter evaluation, `NULL`-excluding, deduplicated table projection from raw database rows into clean facts before rules execute, and stateful `ScriptBundle` execution (`VerdictSpec/Script.lean`) over `setPolicy`, `mutate`, `letGlobal`, and `evaluate` steps.

Lean doesn't parse SQL strings, optimize query plans, or model PostgreSQL or SQLite internals. Instead, the differential fuzzer in [`../../harness/fuzzer/`](../../harness/fuzzer/) runs `verdict-spec --stdio` alongside the other independent reference oracles, executing Verdict's Go and TypeScript SQL compilers on real PostgreSQL and SQLite databases and checking their results against the reference oracles.

## Theorem map

Key properties proved in [`VerdictSpec/Proofs.lean`](VerdictSpec/Proofs.lean):

| Property                              | Engineering guarantee                                                                                                                                         | Key Lean theorems (`VerdictSpec/Proofs.lean`)                                                                                        |
| :------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------- |
| **Executable oracle soundness**       | The compiled fixed-point evaluator matches the inductive derivation semantics, preventing drift between the abstract definition and the running oracle binary | `evalCore_success_source_correct`, `evalCore_source_correct`, `evalCore_correct`, `evalStratum_correct`, `program_grounding_correct` |
| **Default deny**                      | Access is denied whenever no `allow` rule derives a matching tuple                                                                                            | `default_deny`, `no_allow_denies`                                                                                                    |
| **Deny dominance**                    | A matching `deny` rule always overrides any matching `allow` rule                                                                                             | `deny_dominance`                                                                                                                     |
| **Guaranteed cycle termination**      | Fixed-point saturation terminates even when folders, groups, or roles contain circular references                                                             | `fixed_point_bound`, `step_decreases`, `saturate_closed`                                                                             |
| **Order and duplicate invariance**    | Reordering rules, permuting physical table rows, or duplicating rows never changes authorization or query results                                             | `evalCore_authorize_invariance`, `evalCore_invariance`, `projectTables_invariance`, `stratum_invariance`                             |
| **`NULL`-excluding table projection** | `NULL` cells in mapped columns never leak into derived facts, bypass `@where` filters, or introduce duplicate facts                                           | `projectRow_total`, `projectTables_nodup`, `projectTables_origin`                                                                    |
| **Positive proof-witness soundness**  | Accepted proof witnesses match the full stratified decision, and every step in a non-empty witness is grounded in a valid positive derivation                 | `checkWitness_sound`, `witness_soundness`, `checkSteps_sound`, `grounded_steps_sound`                                                |

## File layout

| File                                                                          | Responsibility                                                                                                                                                                   |
| :---------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`VerdictSpec/Types.lean`](VerdictSpec/Types.lean)                            | Core values (`Identity`, `Int64`, `String`, `Bool`, `Timestamp`), rule ASTs, table mappings, and canonical ordering                                                              |
| [`VerdictSpec/Core.lean`](VerdictSpec/Core.lean)                              | Inductive derivation rules (`Derives`, `SourceProgramDerives`) and computable stratified least-fixed-point evaluator (`evalCore`, `evalAuthorize`)                               |
| [`VerdictSpec/Mapping.lean`](VerdictSpec/Mapping.lean)                        | `@where` filter evaluation and `NULL`-excluding table row projection (`projectRow`, `projectTables`)                                                                             |
| [`VerdictSpec/Validate.lean`](VerdictSpec/Validate.lean)                      | Input bundle and script validation (stratification, range restriction, types, general-profile `fact` helper heads, physical column-type and entity-cell mappings, `prove` goals) |
| [`VerdictSpec/Evaluate.lean`](VerdictSpec/Evaluate.lean)                      | Request execution (`authorize`, `enumerate`, `filter`, `sqlExists`, `sqlEnumerate`, `prove`, `pairedExists`, `query`)                                                            |
| [`VerdictSpec/Script.lean`](VerdictSpec/Script.lean)                          | Stateful `ScriptBundle` execution (`setPolicy`, `mutate`, `letGlobal`, `evaluate`) returning `RequestResult[]` for evaluation steps only                                         |
| [`VerdictSpec/Proofs.lean`](VerdictSpec/Proofs.lean)                          | Machine-checked proofs covering the property families in the theorem map                                                                                                         |
| [`VerdictSpec/Json.lean`](VerdictSpec/Json.lean)                              | NDJSON stdio wire serialization for `SemanticBundle` (`{ id, bundle }`) and `ScriptBundle` (`{ id, scriptBundle }`) requests                                                     |
| [`VerdictSpec/Tests.lean`](VerdictSpec/Tests.lean) & [`Main.lean`](Main.lean) | Sanity checks and the `verdict-spec --stdio` CLI entrypoint                                                                                                                      |

## Local build and audit

Install Lean via [`elan`](https://github.com/leanprover/elan) (the toolchain version is pinned in [`lean-toolchain`](lean-toolchain)), then build and type-check the proofs:

```bash
cd lean/verdict-spec
lake build
```

`lake build` verifies every theorem in `VerdictSpec/Proofs.lean` and compiles `.lake/build/bin/verdict-spec`. To confirm directly that no proof relies on `sorry`, `admit`, or custom `axiom` declarations:

```bash
grep -rnE '\b(sorry|admit|axiom)\b' VerdictSpec/
```

No proof shortcuts appear in the output (only comment or identifier matches, and CI enforces this automatically with a comment-aware check).

## Data invariants

`VerdictSpec/Invariant.lean` checks context activation and finite-domain satisfaction over request facts. For bundles with declarations, the stdio response includes `holdsDataInvariants` in request order. `guardedConformsRequest` checks exact decisions when invariants hold and typed results when they fail.

`Proofs.lean` proves exactness, reflexivity and positive replay soundness. The replay theorem checks negative premises against the request facts and requires cited invariants to hold. It covers chained implications, unary context equalities and positive rule instances.

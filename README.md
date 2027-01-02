# Verdict Conformance

`verdict-conformance` is the formal specification, independent reference oracle suite, and differential fuzzing harness for [Verdict](https://useverdict.dev/), a statically typed logic-to-SQL compiler for application authorization and relational queries.

This repository verifies that Verdict's production SQL compilers (`useverdict.dev/go/verdict` for Go and `@useverdict/*` for TypeScript, with Rust planned) preserve exact deductive semantics across query planning, optimization passes, ahead-of-time SQL generation, and execution on real PostgreSQL and SQLite databases.

## Verification architecture

Verdict combines a machine-checked Lean 4 executable specification with differential fuzzing across three non-overlapping verification loops. [AWS Cedar](https://www.cedarpolicy.com/) uses a similar proof-and-fuzzing split, proving core semantic properties in Lean 4 and checking implementation conformance through randomized differential testing. Verdict extends that model to compiled SQL executed on real PostgreSQL and SQLite databases, cross-checks its reference semantics against an external C++ Datalog engine, and exports a zero-dependency Node.js harness so SDK repositories can gate every change without native proof or Datalog toolchains.

```text
                       Shared workload generator & shrinker
                            (@useverdict/conformance)
                                        |
        +-------------------------------+-------------------------------+
        |                               |                               |
  1. Oracle Triad gate         2. Portable SDK CI gates       3. Released-SDK Lean audits
  (verdict-conformance)         (verdict & verdict-go)          (verdict-conformance)
        |                               |                               |
  Lean 4 == Soufflé ==          Candidate Go / TS code          Published Go / TS releases
   @useverdict/oracle            vs. @useverdict/oracle          vs. Lean 4 verdict-spec
        |                               |                               |
  Certifies the portable        Fast PR smoke + full            Direct Lean 4 audit on
  TS oracle before release      main-branch conformance         PostgreSQL & SQLite -> reproducers/
```

For wire contracts, capability gating, intra-engine parity checks, and persistent worker architecture, see [Conformance architecture](docs/architecture.md).

## Independent reference oracles

Verifying a SQL compiler requires an independent reference implementation, or oracle, that computes the expected authorization and query answers for any policy and dataset. Comparing a production compiler against a single reference written by the same team risks repeating the same blind spots in both. Verdict cross-checks three reference oracles with distinct architectures and lineages in a dedicated Triad campaign. Any disagreement fails verification. Production campaigns use Lean directly as their reference.

- **Lean 4 (`lean/verdict-spec`):** Formalizes Verdict's core deductive semantics (`VerdictSpec/Core.lean`), nullable physical table projection (`VerdictSpec/Mapping.lean`), and stateful script execution (`VerdictSpec/Script.lean`), with machine-checked proofs in `VerdictSpec/Proofs.lean` compiling with zero `sorry`, zero `admit`, and zero custom axioms. Lean compiles this proved specification directly into an executable oracle (`verdict-spec --stdio`).
- **64-bit Soufflé (`runners/souffle`):** A mature, independently built C++ Datalog engine with a distinct internal execution architecture, hardened outside Verdict by another community. Because Verdict's core language rests on finite stratified Datalog, Soufflé evaluates the same policies and datasets directly as an external cross-check.
- **`@useverdict/oracle` (`packages/oracle`):** A compact, straightforward, dependency-free TypeScript implementation of textbook stratified least-fixed-point evaluation, in-memory row projection, and stateful `ScriptBundle` execution, with zero imports from Verdict's compilers. Once certified against Lean 4 and Soufflé in the Triad campaign, it powers [`@useverdict/conformance`](packages/conformance/README.md) for fast, native-binary-free conformance checks inside Verdict's SDK repositories.

## Proven vs. empirically tested

Lean 4 proofs cover the core language semantics and table-to-fact projection for all valid inputs, but they don't verify the Go and TypeScript SQL compilers or database engine internals. Instead, each compiler's generated SQL runs on real databases and is checked against Lean through empirical differential fuzzing.

| Guarantee                                  | Verification method               | Scope and artifact                                                                                                                                                                                                                 |
| :----------------------------------------- | :-------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Executable oracle soundness**            | Machine-checked Lean 4 proof      | `evalCore_correct` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) proves the executable evaluator matches the inductive derivation semantics.                                                           |
| **Default deny and deny dominance**        | Machine-checked Lean 4 proof      | `default_deny` and `deny_dominance` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) prove no access is granted without a matching `allow` and any `deny` overrides `allow`.                              |
| **Cycle termination and order invariance** | Machine-checked Lean 4 proof      | `fixed_point_bound` and `evalCore_invariance` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) prove saturation terminates on circular graphs and rule or row order never alters results.                 |
| **`NULL`-excluding table projection**      | Machine-checked Lean 4 proof      | `projectRow_total` and `projectTables_nodup` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) prove `NULL` cells never leak into facts and projected facts are deduplicated.                              |
| **Positive proof-witness soundness**       | Machine-checked Lean 4 proof      | `checkWitness_sound` and `witness_soundness` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) prove accepted proof witnesses match the stratified decision and ground every step in positive derivations. |
| **Compiled SQL and driver parity**         | Empirical differential fuzzing    | Go (`pgx`, `database/sql`, `verdict-gen` AOT, `sqlgen.InlineSQL`) and TypeScript (`@useverdict/postgres`, `@useverdict/sqlite`) checked on real PostgreSQL and SQLite databases.                                                   |
| **SQL shape and query-plan gates**         | Empirical scenario and CST checks | Bundled PostgreSQL and SQLite scenario suites validate emitted SQL telemetry, CST structure, EXPLAIN index scans, and exact known-failure baselines via `@useverdict/conformance`.                                                 |
| **Malformed-input resilience**             | Empirical negative fuzzing        | Malformed `.vd` policies and host-SQL templates executed against Go and TypeScript parsers to verify structured diagnostics with no panics or hangs.                                                                               |

See [`lean/verdict-spec/README.md`](lean/verdict-spec/README.md) for the full theorem map and proof-audit commands.

## Fuzzing campaigns

The harness in `harness/fuzzer/` generates typed policy, schema, and request workloads spanning pure deductive logic, physical SQL execution, and malformed-input safety. When a target produces a discrepancy, an automatic delta-debugging shrinker minimizes the policy, rules, and table rows and re-verifies the reduced fixture against Lean 4 before saving a reproducer.

### Oracle differential fuzzing (`fuzz:triad`)

The Triad campaign compares Lean, Soufflé, and the TypeScript oracle across deductive, physical, and committed scenario workloads (19 scenarios, 38 PostgreSQL and SQLite dialect variants). It exercises mutual recursion, logical `timestamptz`, derived negation, positive proof-witness goals, and paired dual-fragment `sql.exists` modes. These generated features are reserved for the Triad campaign while the SDK campaigns exercise the common released language surface.

### Pure deductive logic (`fuzz:level1`)

Level 1 tests multi-hop joins, recursive hierarchies with cycles, stratified negation, `deny` overrides, runtime bindings, and scalar comparisons across canonical 1:1 tables and split fact stores.

### Physical SQL and host execution (`fuzz:level2`)

Level 2 exercises physical database schemas and dialect edge cases: multi-table unions, table-plus-context unions, mapped row filters, `NULL` cells in nullable columns, duplicate rows, PostgreSQL `uuid`, `bigint` (homogeneous `text` entity identities with `bigint` `int` columns), `text`, and `mixed` storage profiles with B-tree index metadata, `timestamptz` columns, and 64-bit integer extremes.

Each workload runs sequential requests on a single compiled client to catch hot-cache parameter mix-ups, and asserts cross-operation parity across `authorize`, `enumerate`, `filter`, and composable SQL (`is_authorized` / `authorized_ids` / `sql.exists` / `sql.enumerate`).

### Bundled SQL scenarios and structural gates

`verdict-conformance scenarios` runs a bundled corpus of 19 committed `.vd` scenarios (38 dialect variants across PostgreSQL and SQLite, covering authorization and general profiles) in strict gate mode. Gate mode also runs on `level1` and `level2` when configured with a target manifest, known-failure baseline, or required telemetry, checking emitted SQL telemetry, dialect-specific CST structure, EXPLAIN index scans, and cross-target shape vectors.

### Frontend conformance (`frontend`)

`verdict-conformance frontend` checks `.vd` compiler frontend behavior across parsing, static validation, diagnostics, and `@profile("authorization")` / `@profile("general")` language rules, including general-profile `fact` declarations that also head helper rules.

### Stateful scripts (`scripts`)

`verdict-conformance invariants` checks `@data_invariant` policies against satisfying and stale inputs. It compares decisions and verifies proof citations on satisfying requests, checks result types on stale requests, and repeats queries with and without context facts. See the [campaign options](packages/conformance/README.md#data-invariants).

`verdict-conformance scripts` (`--seeds` default `200`) runs multi-step `ScriptBundle` workloads (`setPolicy`, `mutate`, `letGlobal`, and `evaluate` steps) against SDK workers and the reference oracle, verifying policy reloads, fact insertions and deletions, script-level global rebinding, and per-evaluation isolation. Workers receive `{ id, scriptBundle }` and return `{ id, ok: true, requests: RequestResult[] }` for evaluation steps only.

### Malformed input safety (`fuzz:negative`)

The negative campaign feeds malformed `.vd` policies (including zero-arity, excess-arity, and `bigint` entity mapping declarations) and invalid host-SQL templates into the Go and TypeScript parsers to confirm they return structured diagnostics without panicking or hanging.

## Regressions caught

This verification approach has caught real correctness bugs across both the Go and TypeScript SQL compilers. Each minimized failure is captured as a permanent regression test in this repository; see [`reproducers/`](reproducers/README.md) for the historical catalog, minimized fixtures, campaign scorecards, and root-cause analyses.

## Repository layout

| Path                                                                             | Role                                                                                                                                                      |
| :------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Language](spec/LANGUAGE.md) and [grammar](spec/verdict.ebnf)                    | Language semantics and EBNF syntax                                                                                                                        |
| [Codegen config](spec/VERDICT_GEN.md) and [schema](spec/verdict.gen.schema.json) | Unified `verdict.gen.yaml` specification and JSON Schema for AOT SDK and inline SQL generation                                                            |
| [`lean/verdict-spec/`](lean/verdict-spec/README.md)                              | Lean 4 specification, machine-checked proofs (zero `sorry`), and compiled executable oracle                                                               |
| [`packages/oracle/`](packages/oracle/README.md)                                  | `@useverdict/oracle`: compact, dependency-free TypeScript reference evaluator and NDJSON worker                                                           |
| [`packages/conformance/`](packages/conformance/README.md)                        | `@useverdict/conformance`: portable workload generator, bundled SQL scenarios, CST/EXPLAIN gates, delta-debugging shrinker, and `verdict-conformance` CLI |
| `runners/souffle/`                                                               | Independent 64-bit Soufflé Datalog translator and runner                                                                                                  |
| `runners/go/`                                                                    | Persistent Go conformance worker (`pgx`, `database/sql`, `verdict-gen` AOT, `sqlgen.InlineSQL`, negative checks)                                          |
| `runners/ts/`                                                                    | Persistent TypeScript conformance worker (`@useverdict/postgres`, `@useverdict/sqlite`, negative checks)                                                  |
| `harness/fuzzer/`                                                                | Repository coordinator for three-oracle Triad campaigns and direct Lean 4 audits of published Go and TypeScript SDKs                                      |
| [`reproducers/`](reproducers/README.md)                                          | Minimized regression fixtures, campaign scorecards, and root-cause analyses                                                                               |
| [`docs/architecture.md`](docs/architecture.md)                                   | Technical reference for the three-loop topology, workload schema, wire contracts, capability gating, and shrinking                                        |

## Running verification locally

Prerequisites: Node.js 24+, `pnpm` 12.8.1+, Lean 4 (`elan` / `lake`), Soufflé (64-bit domain build, provisioned via `scripts/ensure-souffle.sh`), Go 1.25+ (for `runners/go`), and PostgreSQL 18 (for real PostgreSQL campaigns).

Verify the Lean 4 proofs and build the executable specification (fails if any proof is incomplete or uses `sorry`):

```bash
(cd lean/verdict-spec && lake build)
```

Run workspace formatting, lint, builds, typechecks, and unit tests:

```bash
pnpm install --frozen-lockfile
pnpm check
```

Run differential fuzzing campaigns locally (build the Go worker first and set `VERDICT_TEST_POSTGRES_URL` for PostgreSQL campaigns):

```bash
# Cross-check the reference oracles (Lean 4 == Soufflé == @useverdict/oracle)
pnpm fuzz:triad --seeds 200

# Build the Go conformance worker
(cd runners/go && CGO_ENABLED=0 go build -o ./bin/verdict-go-worker .)

# Level 1: pure deductive logic: Go and TypeScript against Lean
# Add --replay-baseline to expand ordinary/AOT seed sets and require every scoped baseline entry to be observed (enabled in CI on main only)
pnpm fuzz:level1 --seeds 20 --aot-seeds 2 --baseline conformance-baseline.json

# Level 2: physical PostgreSQL and SQLite schemas, NULLs, duplicates, AOT, and SQL inlining
pnpm fuzz:level2 --pg-seeds 15 --sqlite-seeds 10 --aot-seeds 2 --baseline conformance-baseline.json --manifest conformance-manifest.json

# Scenarios: bundled SQL authorization corpus with CST/EXPLAIN gates and known-failure baseline enforcement
node packages/conformance/dist/cli.js scenarios --dialect pg \
  --worker "go-pgx=runners/go/bin/verdict-go-worker --stdio --adapter pgx" \
  --worker "postgres-mapped=node runners/ts/dist/cli.js --stdio --backend postgres-mapped" \
  --baseline conformance-baseline.json --manifest conformance-manifest.json

# Frontend: .vd frontend language and profile conformance
node packages/conformance/dist/cli.js frontend --blood-wasm ./verdict.wasm \
  --worker "frontend=./frontend-worker --stdio"

# Scripts: stateful multi-step ScriptBundle differential testing (--seeds defaults to 200)
node packages/conformance/dist/cli.js scripts --seeds 200 \
  --worker "scripts=./script-worker --stdio"

# Negative: malformed .vd policy and host-SQL no-panic checks
pnpm fuzz:negative --seeds 100
```

## License

Verdict is licensed under the [Apache License, Version 2.0](LICENSE).

**Trademarks:** Verdict™ and the Verdict logos and wordmarks (in any color or configuration) are product names and trademarks of Marc Porciuncula (trading as Strange Computer). The Apache-2.0 license does not grant permission to use the Verdict name, wordmarks, or logos to endorse, promote, or brand derivative works or third-party services; see [NOTICE](NOTICE) and Section 6 of the [LICENSE](LICENSE).

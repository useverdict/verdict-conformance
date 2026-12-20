# Verdict Conformance

`verdict-conformance` is the formal specification, independent reference oracle suite, and differential fuzzing harness for [Verdict](https://useverdict.dev/), a statically typed logic-to-SQL compiler for application authorization and relational queries.

This repository verifies that Verdict's production SQL compilers (`useverdict.dev/go/verdict` for Go and `@useverdict/*` for TypeScript, with Rust planned) preserve exact deductive semantics across query planning, optimization passes, ahead-of-time SQL generation, and execution on real PostgreSQL and SQLite databases.

## Verification architecture

Verdict combines a machine-checked Lean 4 executable specification with differential fuzzing, checking its SQL compilers against independent reference oracles. [AWS Cedar](https://www.cedarpolicy.com/) uses a similar approach, proving core semantic properties in Lean 4 and verifying implementation conformance through randomized fuzzing. Verdict extends this model to compiled SQL executed on real databases and adds a third-party Datalog engine to the oracle suite.

```text
                +-------------------------------------+
                |    Typed Policy & Table Generator   |
                +------------------+------------------+
                                   |
              +--------------------+--------------------+
              |                    |                    |
              v                    v                    v
    +-------------------+ +-----------------+ +--------------------+
    |  Lean 4 Spec      | |  64-bit Souffle | | @useverdict/oracle |
    |  (proved binary)  | |  (C++ Datalog)  | | (compact naive TS) |
    +---------+---------+ +--------+--------+ +---------+----------+
              |                    |                    |
              +--------------------+--------------------+
                                   |
                                   v
             +-------------------------------------------+
             |  100% oracle agreement required before    |
             |  judging any production SQL compiler      |
             +---------------------+---------------------+
                                   |
                  +----------------+----------------+
                  |                                 |
                  v                                 v
       +---------------------+           +---------------------+
       | Go Compiler         |           | TypeScript Compiler |
       | pgx, database/sql,  |           | @useverdict/postgres|
       | verdict-gen AOT,    |           | @useverdict/sqlite  |
       | sqlgen.InlineSQL    |           |                     |
       +----------+----------+           +----------+----------+
                  |                                 |
                  +----------------+----------------+
                                   |
                                   v
             +-------------------------------------------+
             |     Real PostgreSQL & SQLite Execution    |
             |   Cross-operation parity & hot-cache test |
             +---------------------+---------------------+
                                   | (on discrepancy)
                                   v
             +-------------------------------------------+
             |   Delta-Debugging Shrinker -> Lean 4      |
             |   Re-verification -> reproducers/         |
             +-------------------------------------------+
```

For wire contracts, capability gating, intra-engine parity checks, and persistent worker architecture, see [Conformance architecture](docs/architecture.md).

## Independent reference oracles

Verifying a SQL compiler requires an independent reference implementation, or oracle, that computes the expected authorization and query answers for any policy and dataset. Comparing a production compiler against a single reference written by the same team risks repeating the same blind spots in both. Verdict instead cross-checks three reference oracles with distinct architectures and lineages, requiring 100% agreement among them before using their results to judge any production compiler:

- **Lean 4 (`lean/verdict-spec`):** Formalizes Verdict's core deductive semantics (`VerdictSpec/Core.lean`) and nullable physical table projection (`VerdictSpec/Mapping.lean`), with machine-checked proofs in `VerdictSpec/Proofs.lean` compiling with zero `sorry`, zero `admit`, and zero custom axioms. Lean compiles this proved specification directly into an executable oracle (`verdict-spec --stdio`).
- **64-bit Soufflé (`runners/souffle`):** A mature, independently built C++ Datalog engine with a distinct internal execution architecture, hardened outside Verdict by another community. Because Verdict's core language rests on finite stratified Datalog, Soufflé evaluates the same policies and datasets directly as an external cross-check.
- **`@useverdict/oracle` (`packages/oracle`):** A compact, straightforward, dependency-free TypeScript implementation of textbook stratified least-fixed-point evaluation and in-memory row projection, with zero imports from Verdict's compilers. It provides an auditable Node.js reference evaluator kept in lockstep with Lean 4 and Soufflé.

## Proven vs. empirically tested

Lean 4 proofs cover the core language semantics and table-to-fact projection for all valid inputs, but they don't verify the Go and TypeScript SQL compilers or database engine internals. Instead, each compiler's generated SQL runs on real databases and is checked against the reference oracles through empirical differential fuzzing.

| Guarantee                                  | Verification method            | Scope and artifact                                                                                                                                                                                                 |
| :----------------------------------------- | :----------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Executable oracle soundness**            | Machine-checked Lean 4 proof   | `evalCore_correct` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) proves the executable evaluator matches the inductive derivation semantics.                                           |
| **Default deny and deny dominance**        | Machine-checked Lean 4 proof   | `default_deny` and `deny_dominance` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) prove no access is granted without a matching `allow` and any `deny` overrides `allow`.              |
| **Cycle termination and order invariance** | Machine-checked Lean 4 proof   | `fixed_point_bound` and `evalCore_invariance` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) prove saturation terminates on circular graphs and rule or row order never alters results. |
| **`NULL`-excluding table projection**      | Machine-checked Lean 4 proof   | `projectRow_total` and `projectTables_nodup` in [`VerdictSpec/Proofs.lean`](lean/verdict-spec/VerdictSpec/Proofs.lean) prove `NULL` cells never leak into facts and projected facts are deduplicated.              |
| **Compiled SQL and driver parity**         | Empirical differential fuzzing | Go (`pgx`, `database/sql`, `verdict-gen` AOT, `sqlgen.InlineSQL`) and TypeScript (`@useverdict/postgres`, `@useverdict/sqlite`) checked on real PostgreSQL and SQLite databases.                                   |
| **Malformed-input resilience**             | Empirical negative fuzzing     | Malformed `.vd` policies and host-SQL templates executed against Go and TypeScript parsers to verify structured diagnostics with no panics or hangs.                                                               |

See [`lean/verdict-spec/README.md`](lean/verdict-spec/README.md) for the full theorem map and proof-audit commands.

## Fuzzing campaigns

The harness in `harness/fuzzer/` generates typed policy, schema, and request workloads spanning pure deductive logic, physical SQL execution, and malformed-input safety. When any target disagrees with the reference oracles or crashes, an automatic delta-debugging shrinker minimizes the policy, rules, and table rows and re-verifies the reduced fixture against Lean 4 before saving a reproducer.

### Pure deductive logic (`fuzz:level1`)

Level 1 tests multi-hop joins, recursive hierarchies with cycles, stratified negation, `deny` overrides, runtime bindings, and scalar comparisons across canonical 1:1 tables and split fact stores.

### Physical SQL and host execution (`fuzz:level2`)

Level 2 exercises physical database schemas and dialect edge cases: multi-table unions, table-plus-context unions, mapped row filters, `NULL` cells in nullable columns, duplicate rows, mixed `uuid`/`text`/`varchar` keys for the same entity type, `timestamptz` columns, and 64-bit integer extremes.

Each workload runs sequential requests on a single compiled client to catch hot-cache parameter mix-ups, and asserts cross-operation parity across `authorize`, `enumerate`, `filter`, and composable SQL (`is_authorized` / `authorized_ids` / `sql.exists` / `sql.enumerate`).

### Malformed input safety (`fuzz:negative`)

The negative campaign feeds malformed `.vd` policies and invalid host-SQL templates into the Go and TypeScript parsers to confirm they return structured diagnostics without panicking or hanging.

## Regressions caught

This verification approach has caught real correctness bugs across both the Go and TypeScript SQL compilers. Each minimized failure is captured as a permanent regression test in this repository; see [`reproducers/`](reproducers/README.md) for the historical catalog, minimized fixtures, campaign scorecards, and root-cause analyses.

## Repository layout

| Path                                                | Role                                                                                                               |
| :-------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| [`lean/verdict-spec/`](lean/verdict-spec/README.md) | Lean 4 specification, machine-checked proofs (zero `sorry`), and compiled executable oracle                        |
| [`packages/oracle/`](packages/oracle/README.md)     | `@useverdict/oracle`: compact, dependency-free TypeScript reference evaluator and NDJSON worker                    |
| `runners/souffle/`                                  | Independent 64-bit Soufflé Datalog translator and runner                                                           |
| `runners/go/`                                       | Persistent Go conformance worker (`pgx`, `database/sql`, `verdict-gen` AOT, `sqlgen.InlineSQL`, negative checks)   |
| `runners/ts/`                                       | Persistent TypeScript conformance worker (`@useverdict/postgres`, `@useverdict/sqlite`, negative checks)           |
| `harness/fuzzer/`                                   | Typed policy and table workload generator, capability-gated multi-engine coordinator, and delta-debugging shrinker |
| [`reproducers/`](reproducers/README.md)             | Minimized regression fixtures, campaign scorecards, and root-cause analyses                                        |
| [`docs/architecture.md`](docs/architecture.md)      | Technical reference for the workload schema, wire contracts, capability gating, and shrinking                      |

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

# Level 1: pure deductive logic across reference oracles, Go, and TypeScript
pnpm fuzz:level1 --seeds 20 --aot-seeds 2

# Level 2: physical PostgreSQL and SQLite schemas, NULLs, duplicates, AOT, and SQL inlining
pnpm fuzz:level2 --pg-seeds 15 --sqlite-seeds 10 --aot-seeds 2

# Negative: malformed .vd policy and host-SQL no-panic checks
pnpm fuzz:negative --seeds 100
```

## License

Verdict is licensed under the [Apache License, Version 2.0](LICENSE).

**Trademarks:** Verdict™ and the Verdict logos and wordmarks (in any color or configuration) are product names and trademarks of Marc Porciuncula (trading as Strange Computer). The Apache-2.0 license does not grant permission to use the Verdict name, wordmarks, or logos to endorse, promote, or brand derivative works or third-party services; see [NOTICE](NOTICE) and Section 6 of the [LICENSE](LICENSE).

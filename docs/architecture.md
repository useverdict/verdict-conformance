# Conformance architecture

This document describes how Verdict's conformance harness generates typed workloads, compares production SQL compilers against Lean, gates optional SDK capabilities, manages persistent workers, and shrinks failing cases. For the high-level verification model and proven-vs-tested boundary, see the [root README](../README.md) and [`lean/verdict-spec/README.md`](../lean/verdict-spec/README.md).

## `SemanticBundle` representation

To exercise query planning, optimization passes, and physical SQL lowering directly, the generator in `harness/fuzzer/` builds a valid, typed `SemanticBundle` AST first and projects it into each target's native input format:

- **Independent reference oracles (`lean/verdict-spec`, `@useverdict/oracle`, `runners/souffle`):** Evaluate the structured `SemanticBundle` directly (with `runners/souffle` translating the AST into `.dl` and `.facts` files), keeping `.vd` parsing out of Lean 4.
- **Production compilers (`runners/go`, `runners/ts`):** Receive the deterministically rendered `.vd` policy string (`renderedPolicyVd`), materialize PostgreSQL or SQLite tables from the bundle's raw rows, and run the public SDK APIs on real databases.

Each `SemanticBundle` defines:

1. **Declarations:** Entity types, predicates, runtime `$globals`, constants, and (in Level 2) physical `@table` and `@where` mappings.
2. **Rules:** Helper rules, `allow` rules, and `deny` rules exercising joins, linear and mutual recursion, cross-component recursion, `fact_only` negation, and scalar comparisons.
3. **Data:** Direct ground facts (Level 1) or physical table rows containing nullable columns, `NULL` values, duplicate rows, and mixed `uuid`/`text`/`varchar` storage (Level 2).
4. **Sequential requests (`requests[]`):** Multiple requests executed in sequence on the **same** compiled client instance to verify cold-to-hot parameter cache rebinding and cross-type string collisions (`User:same`, `Document:same`, `"same"`).

## Fuzzing campaigns

### Oracle Triad (`pnpm fuzz:triad`)

Compares Lean, Soufflé, and the dependency-free TypeScript oracle on generated deductive and physical workloads. Any disagreement fails verification. The Triad generator includes mutual recursion, logical `timestamptz`, nullary predicates, and derived negation; SDK campaigns restrict generation to the common supported language surface. Level 2 additionally exercises physical PostgreSQL `timestamptz:s` and `timestamptz:ms` columns mapped to logical integers.

### Level 1: Pure deductive logic (`pnpm fuzz:level1`)

The Level 1 campaign isolates the core logic compiler without nullable physical-table noise:

- Generates cycles, multi-hop joins, recursion, `fact_only` negation, `deny` overrides, and scalar comparisons.
- Evaluates each bundle on the executable Lean 4 specification to obtain expected results.
- Runs the same bundle on Go (canonical 1:1 `NOT NULL` PostgreSQL tables across Dynamic and batched `verdict-gen` AOT) and TypeScript (`@useverdict/sqlite` split fact store and 1:1 PostgreSQL), checking every result against Lean.

### Level 2: Physical SQL and host execution (`pnpm fuzz:level2`)

The Level 2 campaign exercises the boundary between Verdict's deductive logic and three-valued physical SQL:

- Builds multi-`@table` unions, `@table` + `@context` unions, `@where(...)` filters (`== null`, `!= null`, comparisons, `and`/`or`), `NULL` cells in nullable columns, duplicate physical rows, mixed `uuid`/`text`/`varchar` storage for the same entity type, `timestamptz` columns, and signed 64-bit integer extremes.
- Executes each generated schema through Go (`pgx`, `database/sql`, `verdict-gen` `specialized` and `shared` AOT modes, and `sqlgen.InlineSQL`) and TypeScript (`@useverdict/postgres` mapped and `@useverdict/sqlite` mapped), comparing the database results against Lean.

### Negative fuzzing (`pnpm fuzz:negative`)

The negative campaign sends malformed `.vd` policies and invalid host-SQL templates to the Go and TypeScript workers (`--negative-stdio`). Both parsers and validators must return structured error diagnostics without panicking, crashing, or hanging.

## Intra-engine consistency checks

On every Level 1 and Level 2 bundle, each SQL target must match Lean and stay internally consistent across every public evaluation mode:

- **Cross-operation parity:** Over the candidate domain in each request, `authorize`, `enumerate`, `filter` (preserving input order and duplicate multiplicity), `sql.exists` / `is_authorized`, and `sql.enumerate` / `authorized_ids` must identify the exact same set of authorized resources.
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

To run thousands of randomized database schemas with minimal per-seed process startup and zero schema lock contention, `harness/fuzzer/` manages persistent worker pools over line-delimited JSON (`NDJSON`) on stdin/stdout.

Each production campaign worker slot owns a persistent `verdict-spec --stdio` process and the selected SDK workers. Go and TypeScript workers use dedicated scratch PostgreSQL schemas and TypeScript also uses in-memory SQLite. Triad worker slots evaluate the TypeScript oracle in-process, use a pool of Lean processes, and batch Soufflé invocations. For Go AOT coverage, `verdict-gen` compilation is amortized by compiling batches of generated policies together rather than paying `go build` startup on each seed.

## Automatic delta-debugging shrinker

On any discrepancy or unexpected error, `harness/fuzzer/src/shrinker.ts` reduces the failing `SemanticBundle` to a minimal reproducer through a deterministic pipeline:

1. Isolate the failing request and operation within `requests[]`.
2. Prune unused rules and declarations while preserving the failure.
3. Binary-search physical table rows and `@context` facts to remove irrelevant data.
4. Re-verify the minimized fixture against Lean 4 (`verdict-spec --stdio`) before saving the reproducer.

### SQL inlining operation support

The Go inline worker executes `sql.exists` and `sql.enumerate` through `sqlgen.InlineSQL`. When the compiler reports a documented static capability limit, the worker returns `{ "kind": "unsupported", "reason": "..." }` for that operation and continues the request.

| Reason                         | Capability limit                                                                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `context-relation`             | A reachable `@context` relation requires request facts that static SQL generation cannot supply.                       |
| `mixed-storage-authorized-ids` | `verdict.authorized_ids` requires a bare resource type whose reachable mappings have a single PostgreSQL storage type. |

The reference oracles always produce semantic results. The campaign verifies every supported operation, including cross-operation parity, and fails on any unexpected diagnostic or discrepancy. The Level 2 scorecard reports fully verified bundles, partially verified bundles, verified inline operations, and unsupported operation counts grouped by reason. Bundle-level capability skips remain separate.

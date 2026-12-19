# TypeScript 0.3.0-alpha.0 regressions

These minimized `SemanticBundle` fixtures reproduce four distinct compiler discrepancies observed in `@useverdict/*@0.3.0-alpha.0` against Lean 4 (`verdict-spec --stdio`), `@useverdict/oracle`, 64-bit Soufflé, and `verdict-go@v0.3.0-alpha.10`. The campaign re-verifies each minimized fixture against Lean 4 before saving it.

## Distinct root causes

| Fixture                         | Signature                  | Backend        | Root cause in `@useverdict/*@0.3.0-alpha.0`                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------- | -------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pg-clause-scope.json`          | `pg-clause-scope`          | PostgreSQL 1:1 | `sql.exists` fails plan validation with `[clause-scope] Clause goal must use the clause scope` when compiling a disjunctive `deny` rule combining fact and recursive predicates against a mismatched candidate entity type.                                                                                                                                                                                                              |
| `pg-parameter-count.json`       | `pg-parameter-count`       | PostgreSQL 1:1 | PostgreSQL SQL rendering prunes or simplifies a branch containing bound parameters without removing those values from the parameter array, causing PostgreSQL `08P01` (`bind message supplies N parameters, but prepared statement "" requires M`).                                                                                                                                                                                      |
| `pg-outer-column-initplan.json` | `pg-outer-column-initplan` | PostgreSQL 1:1 | Correlated `sql.exists` (including `strategy: "semi-join"` falling back to correlated mode on recursive policies) wraps the outer candidate column in `WITH RECURSIVE "verdict_outer_column" AS (SELECT <col> AS "value")` and reads it inside nested `EXISTS` InitPlans. PostgreSQL evaluates those InitPlans once on the first outer candidate row and reuses the cached result for subsequent rows, skewing `allow`, `deny`, or both. |
| `sqlite-bigint-global.json`     | `sqlite-bigint-global`     | SQLite split   | Non-safe-integer 64-bit integer global bindings are encoded as SQLite `TEXT` parameters and compared against `INTEGER` column expressions. SQLite orders every `INTEGER` below `TEXT` and never considers them equal.                                                                                                                                                                                                                    |

## 5,000-seed Level 1 scorecard

Measured with `pnpm fuzz:level1 --seeds 5000 --aot-seeds 250` against PostgreSQL 18 (1,496.0s wall-clock):

| Target                                   | Passed | Failed | Discrepancy breakdown                                                             |
| ---------------------------------------- | ------ | ------ | --------------------------------------------------------------------------------- |
| `lean` (`verdict-spec --stdio`)          | 5,000  | 0      | none                                                                              |
| `oracle` (`@useverdict/oracle`)          | 5,000  | 0      | none                                                                              |
| `souffle` (64-bit Soufflé)               | 5,000  | 0      | none                                                                              |
| `go-dynamic` (`verdict-go`)              | 5,000  | 0      | none                                                                              |
| `go-aot-specialized` (`verdict-gen`)     | 250    | 0      | none                                                                              |
| `go-aot-shared` (`verdict-gen`)          | 250    | 0      | none                                                                              |
| `sqlite-split` (`@useverdict/sqlite`)    | 4,934  | 66     | `sqlite-bigint-global`: 66                                                        |
| `postgres-1to1` (`@useverdict/postgres`) | 3,915  | 1,085  | `pg-parameter-count`: 768, `pg-clause-scope`: 271, `pg-outer-column-initplan`: 46 |

## Reproduction

Run `pnpm fuzz:level1 --seeds 5000 --aot-seeds 250` with `runners/go/bin/verdict-go-worker` built and PostgreSQL available to regenerate the campaign scorecard and minimized fixtures. Cases that error on an earlier operation can mask later discrepancies within the same bundle. Any unrecognized TypeScript discrepancy, or any discrepancy in `verdict-go` or the Oracle Triad, fails the campaign immediately; pass `--strict` to fail on the four modeled TypeScript regressions as well.

The common Level 1 campaign surface excludes `timestamptz`, nullary predicates, and mutually recursive predicate groups. Each bundle executes sequential requests on one client and checks cross-operation parity across `authorize`, `enumerate`, `filter`, `sql.exists`, `sql.enumerate`, and `query`.

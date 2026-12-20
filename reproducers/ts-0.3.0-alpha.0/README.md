# TypeScript 0.3.0-alpha.0 regressions

These minimized `SemanticBundle` fixtures reproduce five distinct compiler discrepancies observed in `@useverdict/*@0.3.0-alpha.0` against Lean 4 (`verdict-spec --stdio`), `@useverdict/oracle`, 64-bit Soufflé, and `verdict-go@v0.3.0-alpha.10`. The campaign re-verifies each minimized fixture against Lean 4 before saving it.

The parameter-count defect is fixed in `0.3.0-alpha.1`. Any recurrence fails the campaign. See the [current regression catalog and scorecard](../ts-0.3.0-alpha.1/README.md).

## Distinct root causes

| Fixture                           | Signature                    | Backend                              | Root cause in `@useverdict/*@0.3.0-alpha.0`                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ---------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pg-clause-scope.json`            | `pg-clause-scope`            | PostgreSQL 1:1 / mapped              | `sql.exists` fails plan validation with `[clause-scope] Clause goal must use the clause scope` when compiling a disjunctive `deny` rule combining fact and recursive predicates against a mismatched candidate entity type.                                                                                                                                                                                                                |
| `pg-parameter-count.json`         | `pg-parameter-count`         | PostgreSQL 1:1 / mapped              | PostgreSQL SQL rendering prunes or simplifies a branch containing bound parameters without removing those values from the parameter array, causing PostgreSQL `08P01` (`bind message supplies N parameters, but prepared statement "" requires M`).                                                                                                                                                                                        |
| `pg-outer-column-initplan.json`   | `pg-outer-column-initplan`   | PostgreSQL 1:1 / mapped              | Correlated `sql.exists` (including `strategy: "semi-join"` falling back to correlated mode on recursive policies) wraps the outer candidate column in `WITH RECURSIVE "verdict_outer_column" AS (SELECT <col> AS "value")` and reads it inside nested `EXISTS` InitPlans. PostgreSQL evaluates those InitPlans once on the first outer candidate row and reuses the cached result for subsequent rows, skewing `allow`, `deny`, or both.   |
| `sqlite-bigint-global.json`       | `sqlite-bigint-global`       | SQLite split                         | Non-safe-integer 64-bit integer global bindings are encoded as SQLite `TEXT` parameters and compared against `INTEGER` column expressions. SQLite orders every `INTEGER` below `TEXT` and never considers them equal.                                                                                                                                                                                                                      |
| `sqlite-subquery-comparison.json` | `sqlite-subquery-comparison` | SQLite mapped (`@useverdict/sqlite`) | In `@useverdict/engine`'s SQLite relational backend, ordered comparisons between a mapped SQLite column (such as `c1: "integer"`) and a `$global` binding emit an `invalid_comparison` witness, causing `client.sql.exists` and `client.sql.enumerate` SQL composition to throw `[unsupported-subquery-comparison]: SQL composition requires statically valid comparison operands.` even when both operands are statically typed as `int`. |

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

## Level 2 physical-SQL scorecard (5,000 PG + 1,000 SQLite + 250 AOT seeds)

Measured with `pnpm fuzz:level2 --pg-seeds 5000 --sqlite-seeds 1000 --aot-seeds 250 --workers 6` against PostgreSQL 18 (2,721.7s wall-clock). On PostgreSQL seeds, `@useverdict/postgres@0.3.0-alpha.0` skips seeds with mapped `timestamptz:s` or `timestamptz:ms` columns as a documented `UNSUPPORTED_BUNDLE` capability boundary and executes the remaining 2,281 non-timestamptz PostgreSQL seeds:

| Target                                     | Passed | Failed | Skipped | Discrepancy breakdown                                                             |
| ------------------------------------------ | ------ | ------ | ------- | --------------------------------------------------------------------------------- |
| `lean` (`verdict-spec --stdio`)            | 6,000  | 0      | 0       | none                                                                              |
| `oracle` (`@useverdict/oracle`)            | 6,000  | 0      | 0       | none                                                                              |
| `souffle` (64-bit Soufflé)                 | 6,000  | 0      | 0       | none                                                                              |
| `go-pgx` (`verdict-go` `pgx`)              | 5,000  | 0      | 0       | none                                                                              |
| `go-stdsql` (`verdict-go` `database/sql`)  | 5,000  | 0      | 0       | none                                                                              |
| `go-sqlgen-inline` (`sqlgen.InlineSQL`)    | 4,999  | 1      | 0       | `sqlgen-empty-allow-uuid`: 1                                                      |
| `go-aot-specialized` (`verdict-gen`)       | 500    | 0      | 0       | none                                                                              |
| `go-aot-shared` (`verdict-gen`)            | 500    | 0      | 0       | none                                                                              |
| `postgres-mapped` (`@useverdict/postgres`) | 1,812  | 469    | 2,719   | `pg-parameter-count`: 334, `pg-clause-scope`: 117, `pg-outer-column-initplan`: 18 |
| `sqlite-mapped` (`@useverdict/sqlite`)     | 261    | 739    | 0       | `sqlite-subquery-comparison`: 739                                                 |

The 2,719 `postgres-mapped` skips break down into 1,389 `timestamptz:ms` seeds and 1,330 `timestamptz:s` seeds.

## Negative malformed-`.vd` scorecard (1,000 seeds)

Measured with `pnpm fuzz:negative --seeds 1000` (1.5s wall-clock):

| Target        | Passed | Failed | Discrepancy breakdown         |
| ------------- | ------ | ------ | ----------------------------- |
| `ts-negative` | 1,000  | 0      | none                          |
| `go-negative` | 977    | 23     | `untyped-table-arg-panic`: 23 |

## Reproduction

Build `runners/go/bin/verdict-go-worker` and ensure PostgreSQL 18 is available, then run:

- `pnpm fuzz:level1 --seeds 5000 --aot-seeds 250` for Level 1.
- `pnpm fuzz:level2 --pg-seeds 5000 --sqlite-seeds 1000 --aot-seeds 250` for Level 2.
- `pnpm fuzz:negative --seeds 1000` for negative malformed-`.vd` and host-SQL fuzzing.

Cases that error on an earlier operation can mask later discrepancies within the same bundle (for example, `sqlite-subquery-comparison` errors on `sql.exists` before evaluating later operations on `sqlite-mapped`). Any unrecognized TypeScript discrepancy, or any discrepancy in the Oracle Triad, fails the campaign immediately; pass `--strict` to fail on the modeled regressions as well.

The common Level 1 campaign surface excludes `timestamptz`, nullary predicates, and mutually recursive predicate groups. The Level 2 campaign exercises physical table mappings (`@table`, `@where`, `NULL` cells, duplicate rows, multi-table unions, mixed `uuid`/`text`/`varchar`, `timestamptz:s`/`timestamptz:ms` mapped `int` columns on PostgreSQL, `int64` extremes) across sequential requests on one client and checks cross-operation parity across `authorize`, `enumerate`, `filter`, `sql.exists`, `sql.enumerate`, and `query`.

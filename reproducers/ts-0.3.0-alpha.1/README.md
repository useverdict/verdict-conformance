# TypeScript 0.3.0-alpha.1 and Go v0.3.0-alpha.12 regression reconciliation

Stable `@useverdict/*@0.3.0` and `useverdict.dev/go/verdict@v0.3.0` ship the same compiler baselines verified below.

The regression replay suite verifies the three fixed defects against the released SDKs when PostgreSQL is available: `pg-parameter-count` in `@useverdict/postgres@0.3.0-alpha.1`, and `sqlgen-empty-allow-uuid` and `untyped-table-arg-panic` in `useverdict.dev/go/verdict@v0.3.0-alpha.12`. The harness reports any recurrence as fatal by default. Pass `--strict` to make the remaining modeled TypeScript discrepancies fatal.

## What changed from `0.3.0-alpha.0` and `v0.3.0-alpha.10`

`@useverdict/postgres@0.3.0-alpha.1` fixes the `pg-parameter-count` bind-count defect and enables mapped `timestamptz:s` and `timestamptz:ms` columns, so the Level 2 campaign executes every PostgreSQL seed with zero skips. The four remaining `0.3.0-alpha.0` regressions (`pg-clause-scope`, `pg-outer-column-initplan`, `sqlite-bigint-global`, and `sqlite-subquery-comparison`) are still open, and the enabled mapped PostgreSQL surfaces uncover the two missing-relation plan-rendering defects below.

`useverdict.dev/go/verdict@v0.3.0-alpha.12` fixes both `v0.3.0-alpha.10` regressions. Every Go target passes with zero failures across the Level 1, Level 2, and negative campaigns.

## Distinct root causes

| Fixture                            | Signature             | Backend                 | Root cause in `@useverdict/*@0.3.0-alpha.1`                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | --------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pg-missing-relation.json`         | `pg-missing-relation` | PostgreSQL 1:1 / mapped | A policy with no matching allow rule has a deny rule that calls a helper with two branches referencing the same fact relation. The PostgreSQL renderer resolves the fact relation from its plan definitions, where the relation definition is missing, and enumeration fails with `[invalid-plan]: EngineError: Missing relation ["direct",2].` |
| `pg-missing-runtime-relation.json` | `pg-missing-relation` | PostgreSQL mapped       | A helper branch compares a mapped string against a declared runtime global, and a deny-only enumeration attempts to render the missing runtime relation (`verdict_runtime_g_1`, arity 1), failing with the same `[invalid-plan]: EngineError: Missing relation` error.                                                                          |

Both fixtures reduce Level 2 PostgreSQL seeds (`level2-pg-46` and `level2-pg-105`) to three rules, zero data items, and one enumeration request. Lean 4 and the TypeScript oracle agree on the empty enumeration result for each minimized fixture, and Lean 4 verifies both before saving. The same `pg-missing-relation` error also occurs in the Level 1 deductive campaign (`level1-175`).

## 1,000-seed Level 1 scorecard

Measured with `pnpm fuzz:level1 --seeds 1000 --aot-seeds 50` against PostgreSQL 18 (257.4s wall-clock):

| Target                                   | Passed | Failed | Discrepancy breakdown                                                           |
| ---------------------------------------- | ------ | ------ | ------------------------------------------------------------------------------- |
| `lean` (`verdict-spec --stdio`)          | 1,000  | 0      | none                                                                            |
| `oracle` (`@useverdict/oracle`)          | 1,000  | 0      | none                                                                            |
| `souffle` (64-bit Soufflé)               | 1,000  | 0      | none                                                                            |
| `go-dynamic` (`verdict-go`)              | 1,000  | 0      | none                                                                            |
| `sqlite-split` (`@useverdict/sqlite`)    | 983    | 17     | `sqlite-bigint-global`: 17                                                      |
| `postgres-1to1` (`@useverdict/postgres`) | 932    | 68     | `pg-clause-scope`: 50, `pg-outer-column-initplan`: 14, `pg-missing-relation`: 4 |
| `go-aot-specialized` (`verdict-gen`)     | 50     | 0      | none                                                                            |
| `go-aot-shared` (`verdict-gen`)          | 50     | 0      | none                                                                            |

## Level 2 physical-SQL scorecard (1,000 PG + 500 SQLite + 50 AOT seeds)

Measured with `pnpm fuzz:level2 --pg-seeds 1000 --sqlite-seeds 500 --aot-seeds 50` against PostgreSQL 18 (661.7s wall-clock). `@useverdict/postgres@0.3.0-alpha.1` executes every mapped PostgreSQL seed, including mapped `timestamptz:s` and `timestamptz:ms` columns, with zero skips. Each AOT seed executes in both specialized and shared modes across both `pgx` and `database/sql` drivers (100 evaluations per mode):

| Target                                     | Passed | Failed | Skipped | Discrepancy breakdown                                                           |
| ------------------------------------------ | ------ | ------ | ------- | ------------------------------------------------------------------------------- |
| `lean` (`verdict-spec --stdio`)            | 1,500  | 0      | 0       | none                                                                            |
| `oracle` (`@useverdict/oracle`)            | 1,500  | 0      | 0       | none                                                                            |
| `souffle` (64-bit Soufflé)                 | 1,500  | 0      | 0       | none                                                                            |
| `go-pgx` (`verdict-go` `pgx`)              | 1,000  | 0      | 0       | none                                                                            |
| `go-stdsql` (`verdict-go` `database/sql`)  | 1,000  | 0      | 0       | none                                                                            |
| `go-sqlgen-inline` (`sqlgen.InlineSQL`)    | 1,000  | 0      | 0       | none                                                                            |
| `postgres-mapped` (`@useverdict/postgres`) | 922    | 78     | 0       | `pg-clause-scope`: 56, `pg-outer-column-initplan`: 16, `pg-missing-relation`: 6 |
| `sqlite-mapped` (`@useverdict/sqlite`)     | 131    | 369    | 0       | `sqlite-subquery-comparison`: 369                                               |
| `go-aot-specialized` (`verdict-gen`)       | 100    | 0      | 0       | none                                                                            |
| `go-aot-shared` (`verdict-gen`)            | 100    | 0      | 0       | none                                                                            |

The `pg-missing-relation` failures span both root causes above: the missing fact relation ([`pg-missing-relation.json`](./pg-missing-relation.json)) and the missing runtime global relation ([`pg-missing-runtime-relation.json`](./pg-missing-runtime-relation.json)).

## Negative malformed-`.vd` scorecard (1,000 seeds)

Measured with `pnpm fuzz:negative --seeds 1000 --strict` (1.3s wall-clock):

| Target        | Passed | Failed | Discrepancy breakdown |
| ------------- | ------ | ------ | --------------------- |
| `ts-negative` | 1,000  | 0      | none                  |
| `go-negative` | 1,000  | 0      | none                  |

## Reproduction

Build `runners/go/bin/verdict-go-worker` and ensure PostgreSQL 18 is available, then run:

- `pnpm fuzz:level1 --seeds 1000 --aot-seeds 50` for Level 1.
- `pnpm fuzz:level2 --pg-seeds 1000 --sqlite-seeds 500 --aot-seeds 50` for Level 2.
- `pnpm fuzz:negative --seeds 1000 --strict` for negative malformed-`.vd` and host-SQL fuzzing.

Cases that error on an earlier operation can mask later discrepancies within the same bundle (for example, `postgres-mapped` enumeration fails on the missing relation before later operations execute). Any unrecognized TypeScript discrepancy, or any discrepancy in the Oracle Triad, fails the campaign immediately; pass `--strict` to fail on the modeled regressions as well.

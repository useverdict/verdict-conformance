# Go `v0.3.0-alpha.10` regressions

These minimized fixtures reproduce two discrepancies observed in `useverdict.dev/go/verdict@v0.3.0-alpha.10` during the Level 2 physical-SQL and negative malformed-`.vd` certification campaigns against Lean 4 (`verdict-spec --stdio`), `@useverdict/oracle`, and 64-bit Soufflé. The `sqlgen-empty-allow-uuid.json` `SemanticBundle` fixture is delta-shrunk and re-verified against Lean 4 before saving; the `untyped-table-arg-panic.json` policy fixture is line-shrunk against `verdict-go-worker --negative-stdio`.

Both defects are fixed in `v0.3.0-alpha.12`. The harness treats any recurrence as fatal, and the committed fixtures are replayed by the regression suite. See the [current campaign scorecard](../ts-0.3.0-alpha.1/README.md).

## Distinct root causes

| Fixture                        | Signature                 | Surface                           | Root cause in `useverdict.dev/go/verdict@v0.3.0-alpha.10`                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------ | ------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sqlgen-empty-allow-uuid.json` | `sqlgen-empty-allow-uuid` | `sqlgen.InlineSQL`                | In `sqlgen/generator.go` (`inlineCall`), `PhysicalTypes(request)` inspects only `@table` sources reachable from the queried action. When an action has zero matching `allow` rules, `physicalType` falls back to `"text"` for bare entity types in `verdict.authorized_ids`, and `internal/pg/static.go` (`emptyStaticSQL`) emits `SELECT NULL::text AS "value" WHERE FALSE`. Joining that column against a `uuid`-mapped entity primary key fails with PostgreSQL `42883` (`operator does not exist: text = uuid`). |
| `untyped-table-arg-panic.json` | `untyped-table-arg-panic` | `NewAuthorizationClient` / parser | In `sources.go` (`sourceFromMapping`), the `default` branch for column type tags slices `column.Tag[len("identity:"):]` without verifying the `"identity:"` prefix. When a malformed `@table(...) declare p(foo);` policy uses an untyped or lowercase argument name shorter than 9 bytes, client initialization panics with `runtime error: slice bounds out of range [9:3]`.                                                                                                                                       |

## Level 2 physical-SQL scorecard (5,000 PG + 1,000 SQLite + 250 AOT seeds)

Measured with `pnpm fuzz:level2 --pg-seeds 5000 --sqlite-seeds 1000 --aot-seeds 250 --workers 6` against PostgreSQL 18 (2,721.7s wall-clock). Each AOT seed executes in both `specialized` and `shared` modes across both `pgx` and `database/sql` (`stdsql`) drivers (500 executions per AOT mode):

| Target                                    | Passed | Failed | Skipped | Discrepancy breakdown        |
| ----------------------------------------- | ------ | ------ | ------- | ---------------------------- |
| `lean` (`verdict-spec --stdio`)           | 6,000  | 0      | 0       | none                         |
| `oracle` (`@useverdict/oracle`)           | 6,000  | 0      | 0       | none                         |
| `souffle` (64-bit Soufflé)                | 6,000  | 0      | 0       | none                         |
| `go-pgx` (`verdict-go` `pgx`)             | 5,000  | 0      | 0       | none                         |
| `go-stdsql` (`verdict-go` `database/sql`) | 5,000  | 0      | 0       | none                         |
| `go-sqlgen-inline` (`sqlgen.InlineSQL`)   | 4,999  | 1      | 0       | `sqlgen-empty-allow-uuid`: 1 |
| `go-aot-specialized` (`verdict-gen`)      | 500    | 0      | 0       | none                         |
| `go-aot-shared` (`verdict-gen`)           | 500    | 0      | 0       | none                         |

## Negative malformed-`.vd` and host-SQL scorecard (1,000 seeds)

Measured with `pnpm fuzz:negative --seeds 1000` (1.5s wall-clock):

| Target        | Passed | Failed | Discrepancy breakdown         |
| ------------- | ------ | ------ | ----------------------------- |
| `go-negative` | 977    | 23     | `untyped-table-arg-panic`: 23 |
| `ts-negative` | 1,000  | 0      | none                          |

## Reproduction

Build `runners/go/bin/verdict-go-worker` with `cd runners/go && CGO_ENABLED=0 go build -o ./bin/verdict-go-worker .` and ensure PostgreSQL 18 is reachable, then run:

- `pnpm fuzz:level2 --pg-seeds 5000 --sqlite-seeds 1000 --aot-seeds 250` for the full Level 2 physical-SQL and batched AOT campaign.
- `pnpm fuzz:negative --seeds 1000` for the malformed-`.vd` and malformed-host-SQL no-panic campaign.

Any discrepancy on the Oracle Triad or any discrepancy on `go-pgx`, `go-stdsql`, `go-sqlgen-inline`, `go-aot-specialized`, `go-aot-shared`, or `go-negative` fails the campaign immediately. Pass `--strict` to fail on modeled TypeScript regressions as well.

# Minimized regression reproducers

This directory stores minimized regression fixtures for every production compiler discrepancy found during differential fuzzing on real databases and malformed-input testing. Each fixture reduces a failing fuzzer seed to the smallest policy and dataset that still reproduces the defect.

## Regression catalog

| Fixture                                                                                 | Target                                           | Failure mode                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`pg-outer-column-initplan.json`](./ts-0.3.0-alpha.0/pg-outer-column-initplan.json)     | `@useverdict/postgres`                           | Correlated `sql.exists` wraps the outer candidate column in a `WITH RECURSIVE` CTE read inside nested `EXISTS` InitPlans, causing PostgreSQL to cache the first row's result across subsequent rows.       |
| [`pg-parameter-count.json`](./ts-0.3.0-alpha.0/pg-parameter-count.json)                 | `@useverdict/postgres`                           | SQL rendering prunes a branch containing bound parameters without removing the bound values from the parameter array, causing PostgreSQL `08P01` bind-count errors.                                        |
| [`pg-clause-scope.json`](./ts-0.3.0-alpha.0/pg-clause-scope.json)                       | `@useverdict/postgres`                           | `sql.exists` fails plan validation (`[clause-scope]`) on disjunctive `deny` rules mixing fact and recursive predicates against a mismatched candidate entity type.                                         |
| [`sqlite-bigint-global.json`](./ts-0.3.0-alpha.0/sqlite-bigint-global.json)             | `@useverdict/sqlite`                             | Non-safe-integer 64-bit `$global` bindings are encoded as `TEXT` and compared against `INTEGER` columns, breaking equality and ordering in SQLite.                                                         |
| [`sqlite-subquery-comparison.json`](./ts-0.3.0-alpha.0/sqlite-subquery-comparison.json) | `@useverdict/sqlite`                             | Ordered comparisons between a mapped SQLite column and a `$global` binding emit an `invalid_comparison` witness, causing `sql.exists` and `sql.enumerate` to reject statically typed `int` operands.       |
| [`sqlgen-empty-allow-uuid.json`](./go-0.3.0-alpha.10/sqlgen-empty-allow-uuid.json)      | `useverdict.dev/go/verdict` (`sqlgen.InlineSQL`) | Actions with no matching `allow` rules emit `SELECT NULL::text AS "value" WHERE FALSE`, failing with PostgreSQL `42883` (`operator does not exist: text = uuid`) when joined against a `uuid` primary key. |
| [`untyped-table-arg-panic.json`](./go-0.3.0-alpha.10/untyped-table-arg-panic.json)      | `useverdict.dev/go/verdict` (parser)             | Malformed `@table(...)` declarations with an untyped argument shorter than 9 bytes trigger a slice-bounds panic while stripping the `"identity:"` prefix.                                                  |

## Minimization and oracle verification

During differential fuzzing, the harness generates typed policy, schema, and request workloads (`SemanticBundle`) and evaluates each one across the independent reference oracles (Lean 4 `verdict-spec --stdio`, 64-bit Soufflé, and `@useverdict/oracle`). All three reference oracles must reach 100% agreement on the expected result before any production SQL compiler is judged.

When a production compiler diverges from the reference oracles, the harness runs delta-debugging shrinking over rules, table rows, and mappings to isolate a minimal failing `SemanticBundle`. Before writing the fixture to disk, the harness re-verifies the minimized bundle against Lean 4 (`verdict-spec --stdio`) to confirm the reduced case remains valid and unambiguous.

Malformed-`.vd` negative fixtures follow the same minimization discipline: failing inputs are line-shrunk directly against the negative worker until only the lines required to trigger the panic remain.

## Campaign scorecards

- [TypeScript `@useverdict/*@0.3.0-alpha.0`](./ts-0.3.0-alpha.0/README.md): Level 1, Level 2, and negative campaign scorecards and root-cause notes.
- [Go `useverdict.dev/go/verdict@v0.3.0-alpha.10`](./go-0.3.0-alpha.10/README.md): Level 2 and negative campaign scorecards and root-cause notes.

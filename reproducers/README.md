# Minimized regression reproducers

This directory stores minimized regression fixtures for every production compiler discrepancy found during differential fuzzing on real databases and malformed-input testing. Each fixture reduces a failing fuzzer seed to the smallest policy and dataset that still reproduces the defect.

## Regression catalog

| Fixture                                                                                   | Target                                           | Failure mode                                                                                                                                                                                               | Status          |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| [`pg-outer-column-initplan.json`](./ts-0.3.0-alpha.0/pg-outer-column-initplan.json)       | `@useverdict/postgres`                           | Correlated `sql.exists` wraps the outer candidate column in a `WITH RECURSIVE` CTE read inside nested `EXISTS` InitPlans, causing PostgreSQL to cache the first row's result across subsequent rows.       | Open in 0.3.0   |
| [`pg-parameter-count.json`](./ts-0.3.0-alpha.0/pg-parameter-count.json)                   | `@useverdict/postgres`                           | SQL rendering prunes a branch containing bound parameters without removing the bound values from the parameter array, causing PostgreSQL `08P01` bind-count errors.                                        | Fixed in 0.3.0  |
| [`pg-clause-scope.json`](./ts-0.3.0-alpha.0/pg-clause-scope.json)                         | `@useverdict/postgres`                           | `sql.exists` fails plan validation (`[clause-scope]`) on disjunctive `deny` rules mixing fact and recursive predicates against a mismatched candidate entity type.                                         | Open in 0.3.0   |
| [`sqlite-bigint-global.json`](./ts-0.3.0-alpha.0/sqlite-bigint-global.json)               | `@useverdict/sqlite`                             | Non-safe-integer 64-bit `$global` bindings are encoded as `TEXT` and compared against `INTEGER` columns, breaking equality and ordering in SQLite.                                                         | Open in 0.3.0   |
| [`sqlite-subquery-comparison.json`](./ts-0.3.0-alpha.0/sqlite-subquery-comparison.json)   | `@useverdict/sqlite`                             | Ordered comparisons between a mapped SQLite column and a `$global` binding emit an `invalid_comparison` witness, causing `sql.exists` and `sql.enumerate` to reject statically typed `int` operands.       | Open in 0.3.0   |
| [`sqlgen-empty-allow-uuid.json`](./go-0.3.0-alpha.10/sqlgen-empty-allow-uuid.json)        | `useverdict.dev/go/verdict` (`sqlgen.InlineSQL`) | Actions with no matching `allow` rules emit `SELECT NULL::text AS "value" WHERE FALSE`, failing with PostgreSQL `42883` (`operator does not exist: text = uuid`) when joined against a `uuid` primary key. | Fixed in v0.3.0 |
| [`untyped-table-arg-panic.json`](./go-0.3.0-alpha.10/untyped-table-arg-panic.json)        | `useverdict.dev/go/verdict` (parser)             | Malformed `@table(...)` declarations with an untyped argument shorter than 9 bytes trigger a slice-bounds panic while stripping the `"identity:"` prefix.                                                  | Fixed in v0.3.0 |
| [`pg-missing-relation.json`](./ts-0.3.0-alpha.1/pg-missing-relation.json)                 | `@useverdict/postgres`                           | Deny-only enumeration with multiple references to a fact relation fails plan rendering because the relation definition is missing.                                                                         | Open in 0.3.0   |
| [`pg-missing-runtime-relation.json`](./ts-0.3.0-alpha.1/pg-missing-runtime-relation.json) | `@useverdict/postgres`                           | Deny-only enumeration attempts to render a missing runtime-global relation definition.                                                                                                                     | Open in 0.3.0   |

## Minimization and oracle verification

The Oracle Triad campaign (`pnpm fuzz:triad`) cross-checks the shared workload generator across Lean 4 (`verdict-spec --stdio`), 64-bit Soufflé, and `@useverdict/oracle`, requiring 100% agreement across all three reference evaluators. Released-SDK audits in this repository (`pnpm fuzz:level1` and `pnpm fuzz:level2`) then evaluate published Go and TypeScript SQL compilers directly against Lean 4, while SDK repositories run [`@useverdict/conformance`](../packages/conformance/README.md) against in-process `@useverdict/oracle` on pull requests and `main` merges.

When a production compiler diverges from the expected result, the delta-debugging shrinker reduces rules, table rows, and mappings to isolate a minimal failing `SemanticBundle`. In repository audits, the harness re-verifies the minimized bundle against Lean 4 (`verdict-spec --stdio`) before writing the fixture to disk; standalone `verdict-conformance` runs verify minimized fixtures against `@useverdict/oracle` and replay the fixed regression fixtures bundled under `packages/conformance/fixtures/`.

Malformed-`.vd` negative fixtures follow the same minimization discipline: failing inputs are line-shrunk directly against the negative worker until only the lines required to trigger the panic remain.

## Campaign scorecards

- [TypeScript `@useverdict/*@0.3.0-alpha.0`](./ts-0.3.0-alpha.0/README.md): Level 1, Level 2, and negative campaign scorecards and root-cause notes.
- [Go `useverdict.dev/go/verdict@v0.3.0-alpha.10`](./go-0.3.0-alpha.10/README.md): Level 2 and negative campaign scorecards and root-cause notes.

- [TypeScript `@useverdict/*@0.3.0` (`0.3.0-alpha.1`) and Go `verdict-go@v0.3.0` (`v0.3.0-alpha.12`)](./ts-0.3.0-alpha.1/README.md) baseline reconciliation.

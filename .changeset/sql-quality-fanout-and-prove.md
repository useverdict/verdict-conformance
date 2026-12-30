---
"@useverdict/conformance": minor
---

Add opt-in SQL quality gates, fuzzed `prove` goal generation, and a PostgreSQL fanout row-budget suite.

- **SQL quality gates (`--quality-gates`):** Extend `ShapeVector` and `Gates` with zero-tolerance checks (`leaf-fences`, `wrapper-selects`, `non-recursive-laterals`, `redundant-predicates`, `exists-alias`) and optional ceilings (`--max-union-branches`, `--max-repeated-table-refs`, `--max-sql-bytes`) on `level1`, `level2`, and `scenarios`.
- **Fuzzed `prove` goals (`--include-prove`):** Add `includeProve` to `GeneratorOptions`, `CampaignOptions`, `campaignBundle`, `campaignLevel2Bundle`, `generateLevel1Bundle`, and `generateLevel2Bundle` to append deterministic positive and negative `prove` goals in `level1` and `level2` campaigns.
- **PostgreSQL fanout suite (`fanout`):** Add `verdict-conformance fanout`, `generateFanoutBundles(rows = 5000)` (minimum `5`), `runFanout`, and `sumActualRows` to verify oracle parity and enforce a per-operation `Actual Rows` telemetry budget (`--max-actual-rows`, default `50`) from PostgreSQL `EXPLAIN (ANALYZE, FORMAT JSON)` plans.

---
"@useverdict/conformance": minor
---

Use `--sql-oracle blood` to check that a worker stays within Blood’s plan counts and scans each physical table at most as often as Blood. A bare single-table `SELECT *` CTE counts as a direct scan at each reference unless it is `MATERIALIZED`. Use `blood-strict` for exact plan and normalized SQL comparisons.

Updates the bundled Blood release manifest to `v0.0.7`. Select a different release with `--sql-oracle-release PATH` or `VERDICT_BLOOD_RELEASE` to verify and cache its WebAssembly binary. Install `@useverdict/oracle` version `^0.2.0` alongside conformance as a peer dependency.

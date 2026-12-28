---
"@useverdict/conformance": patch
---

Scope default `--baseline` enforcement to evaluated `(target, seed)` pairs and add opt-in `--replay-baseline` (`replayBaseline?: boolean`) for full baseline replay.

- **Default `--baseline`:** Validates the entire baseline file up front, then checks both new failures and stale baseline entries for evaluated `(target, seed)` pairs without expanding the requested seed set or failing on unevaluated entries.
- **Opt-in `--replay-baseline`:** Requires `--baseline`; expands ordinary and AOT seed sets in `level1` and `level2` to include scoped baseline seeds and requires every scoped baseline entry to be observed at completion. `scenarios` accepts `--replay-baseline` to enforce strict completion of all scoped baseline entries.

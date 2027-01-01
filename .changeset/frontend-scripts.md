---
"@useverdict/oracle": minor
"@useverdict/conformance": minor
---

Add stateful `ScriptBundle` evaluation and frontend/script conformance suites:

- **Stateful `ScriptBundle` schema and worker protocol:** `@useverdict/oracle` validates and evaluates v1 `ScriptBundle` payloads (`{ version: 1, seed, steps, renderedScriptVd? }`) with `setPolicy` (`{ policy: SemanticBundle }`), `mutate` (`{ inserts, deletes }`), `letGlobal` (`{ name, value }`), and `evaluate` (`{ id, operations, contextFacts?, runtimeBindings? }`) steps. The `--stdio` worker accepts `{ id, scriptBundle }` requests and returns `{ id, ok: true, requests: RequestResult[] }` containing evaluation step results only.
- **General-profile helper heads:** Declared `fact` predicates in general-profile bundles may also head helper rules.
- **Frontend and script conformance CLI commands:** `@useverdict/conformance` adds `verdict-conformance frontend` for `.vd` frontend and language conformance checks and `verdict-conformance scripts` (`--seeds` default `200`) for stateful multi-step `ScriptBundle` differential testing against `@useverdict/oracle`.

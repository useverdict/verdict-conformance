---
"@useverdict/conformance": patch
---

Sampled `@context` declarations on roughly half of generated Level 2 (`physical-sql`) seeds instead of enabling `acceptContext: true` unconditionally on `direct`, and added an optional `allowContext` override on `GeneratorOptions`. Level 1 (`deductive`) continues to enable `@context` by default unless `allowContext: false` is passed.

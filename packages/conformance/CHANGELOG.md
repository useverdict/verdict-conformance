# @useverdict/conformance

## 0.1.1

### Patch Changes

- 5d83716: Graduated the five TypeScript 0.3.0 regression signatures to fatal checks and bundled their six minimized reproducer fixtures into `verdict-conformance reproducers --suite ts`.
- 5f3cf91: Sampled `@context` declarations on roughly half of generated Level 2 (`physical-sql`) seeds instead of enabling `acceptContext: true` unconditionally on `direct`, and added an optional `allowContext` override on `GeneratorOptions`. Level 1 (`deductive`) continues to enable `@context` by default unless `allowContext: false` is passed.

## 0.1.0

### Minor Changes

- Initial release of the portable Verdict conformance runner, `SemanticBundle` workload generator, delta-debugging shrinker, negative policy mutator, bundled regression fixtures, and `verdict-conformance` CLI powered by `@useverdict/oracle`.

# Verdict Conformance

Formal specification, reference oracle, and differential fuzzing suite for [Verdict](https://useverdict.dev/), a logic-to-SQL compiler for application authorization and relational queries (`.vd`).

## Overview

This repository verifies that Verdict's production SQL compilers (`useverdict.dev/go/verdict` for Go and `@useverdict/*` for TypeScript) return exact two-valued set answers across optimization passes and physical database execution:

- **`lean/verdict-spec`:** Machine-checked Lean 4 formalization of Verdict's core two-valued deductive semantics (`Verdict.Core`) and nullable physical table projection (`Verdict.Mapping`), compiled into an executable reference oracle with zero unproven axioms.
- **`packages/oracle` (`@useverdict/oracle`):** Dependency-free TypeScript reference interpreter implementing textbook stratified least-fixed-point evaluation over `SemanticBundle` inputs, fuzzed continuously against `verdict-spec` and Soufflé.
- **`runners/souffle`:** Standalone 64-bit Soufflé Datalog translator providing an independent third-party deductive cross-check.
- **`harness/fuzzer`:** Structure-aware `SemanticBundle` generator, capability-gated target coordinator, and delta-debugging shrinker exercising production compilers on live PostgreSQL and SQLite engines.

## Verification

Prerequisites: Node.js 24+, `pnpm` 12.8.1+, Lean 4 (`elan` / `lake`), and Soufflé (64-bit domain build) for third-party oracle checks.

```bash
pnpm install --frozen-lockfile
pnpm check
cd lean/verdict-spec && lake build
```

## License

Verdict is licensed under the [Apache License, Version 2.0](LICENSE).

**Trademarks:** Verdict™ and the Verdict logos and wordmarks (in any color or configuration) are product names and trademarks of Marc Porciuncula (trading as Strange Computer). The Apache-2.0 license does not grant permission to use the Verdict name, wordmarks, or logos to endorse, promote, or brand derivative works or third-party services; see [NOTICE](NOTICE) and Section 6 of the [LICENSE](LICENSE).

# Contributing to Verdict Conformance

Verdict is under active development. We are not actively seeking external pull requests right now, but we welcome bug reports and feedback.

For feedback, discrepancy reproducers, or contribution ideas, email [hey@useverdict.dev](mailto:hey@useverdict.dev). Please get in touch before starting work or opening a pull request so we can align on scope.

## AI-assisted contributions

You must understand, review, and verify anything you submit, including AI-assisted work. Do not submit unverified proofs, `sorry` axioms, or automated bulk pull requests.

## Agreed contributions

Use Node.js 24 or later, pnpm 12.8.1, and the pinned Lean 4 toolchain in `lean/verdict-spec/lean-toolchain`. Run `pnpm install --frozen-lockfile`, `pnpm check`, and `lake build` inside `lean/verdict-spec` before submitting changes.

Accepted contributions are licensed under the project's [Apache-2.0 license](LICENSE) (see Section 5, Submission of Contributions).

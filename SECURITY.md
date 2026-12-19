# Security policy

## Supported versions

Security fixes apply to the latest published line of `@useverdict/oracle` and the current `main` branch of `useverdict/verdict-conformance`.

## Report a vulnerability

Submit a private report through [GitHub Security Advisories](https://github.com/useverdict/verdict-conformance/security/advisories/new) or email [hey@useverdict.dev](mailto:hey@useverdict.dev). Keep vulnerability details and unpatched compiler discrepancy reproducers out of public issues, pull requests, and discussions while under review.

Include enough detail to reproduce the issue safely:

- The failing `SemanticBundle` JSON seed or minimal `.vd` policy, schema DDL, and query inputs.
- Affected SDK versions (`useverdict.dev/go/verdict` or `@useverdict/*`), database engine version, and Node.js / Go version.
- Expected oracle output versus observed target output.

Maintainers will review the report privately and coordinate disclosure with you.

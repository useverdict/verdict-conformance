# Release notes

Changesets record consumer-facing changes and prepare package versions and changelogs. Workspace packages are versioned independently.

Run `pnpm changeset` and select the affected package. Write the summary for a package user: explain the behavior that changed and any action required to adopt it.

- Use `patch` for backward-compatible fixes.
- Use `minor` for backward-compatible features.
- Before `1.0.0`, use `minor` for breaking changes and explain the migration.
- At `1.0.0` and later, use `major` for breaking changes.
- Omit Changesets for documentation, tests, and tooling-only changes.

Keep feature pull requests focused on source changes and release notes. Package versions and generated changelogs are updated separately with `pnpm changeset:version` during release preparation.

The configuration selects public npm access. Changesets prepares versions and changelogs; it does not publish packages.

# Verdict Code Generation Configuration (`verdict.gen.yaml`)

Normative specification for the unified `verdict.gen.yaml` configuration file used by Verdict's ahead-of-time (AOT) SDK generators and inline SQL expander (`verdict generate`, `go tool verdict-gen`, and `useverdict-build`). The machine-readable JSON Schema is defined in [verdict.gen.schema.json](verdict.gen.schema.json).

## 1. Document Rules and Path Resolution

- **Single YAML document:** `verdict.gen.yaml` must contain exactly one YAML 1.2 document whose root value is a mapping. Multi-document streams (`---`) are rejected.
- **No aliases or merge keys:** YAML anchors/aliases (`*alias`) and merge keys (`<<`) are rejected anywhere in the document.
- **No duplicate keys:** Duplicate mapping keys at any nesting level are rejected.
- **Strict keys:** Unknown keys inside any supported target, resource, query, or SQL entry are rejected. At the root level, a tool that generates only a subset of languages ignores recognized foreign target keys (`typescript`, `go`, `rust`) as long as at least one target supported by that tool is present; if no supported target is present and unrecognized root keys exist, parsing fails with the unrecognized key names.
- **Relative paths:** `policy` / `program`, target `out` paths, `catalog` output paths, and `sql.inline[].src` / `sql.inline[].out` paths are resolved relative to the directory containing `verdict.gen.yaml`.

## 2. Root Schema

| Field        | Required                  | Type                                     | Description                                                                                                                    |
| ------------ | ------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `version`    | Yes                       | integer (`1`)                            | Configuration schema version. Must be `1`.                                                                                     |
| `policy`     | One of `policy`/`program` | `ProgramSource`                          | Path, glob pattern, or non-empty list of paths/globs resolving to `.vd` source file(s). Mutually exclusive alias of `program`. |
| `program`    | One of `policy`/`program` | `ProgramSource`                          | Path, glob pattern, or non-empty list of paths/globs resolving to `.vd` source file(s). Mutually exclusive alias of `policy`.  |
| `authorize`  | No                        | `Record<Resource, ResourceConfig>`       | Root default authorization resources inherited by SDK targets that omit `authorize`.                                           |
| `queries`    | No                        | `QueryConfig[]`                          | Root default custom queries inherited by SDK targets that omit `queries`.                                                      |
| `context`    | No                        | `ContextModeMap`                         | Root default `@context` availability modes inherited by all targets, resources, queries, and inline SQL entries.               |
| `catalog`    | No                        | `CatalogEntry \| CatalogEntry[]`         | Output path(s) for generated table catalog JSON. Each entry is a non-empty path string or `{ out: "<path>" }`.                 |
| `typescript` | No                        | `TypeScriptTarget \| TypeScriptTarget[]` | One or more TypeScript AOT SDK targets. An empty list is rejected.                                                             |
| `go`         | No                        | `GoTarget \| GoTarget[]`                 | One or more Go AOT SDK targets. An empty list is rejected; output directories (`out`) must be unique after path normalization. |
| `rust`       | No                        | `RustTarget \| RustTarget[]`             | One or more Rust AOT SDK targets (consumed by `useverdict-build`). An empty list is rejected.                                  |
| `sql`        | No                        | `SqlTarget`                              | Inline SQL template expansion (`verdict.is_authorized` and `verdict.authorized_ids`).                                          |

At least one target (`typescript`, `go`, `rust`, `sql`, or `catalog`) must be declared. Exactly one of `policy` or `program` must be specified (providing neither or both is a configuration error).

### Multi-file programs, globs, testing, and LSP resolution

`policy` and `program` accept a single path/glob string or a non-empty list of unique path/glob strings (`ProgramSource`), allowing a Verdict program to be split across multiple `.vd` files. Verdict imposes no canonical or recommended file layout; developers may keep an entire program in one file or split declarations, rules, `test` blocks, and `verify` blocks across files however they prefer:

- **Deterministic cross-SDK glob subset:** Entries use forward-slash (`/`) POSIX relative paths supporting `*` (single segment wildcard), `?` (single character), and `**` (zero or more directory segments), resolved relative to the directory containing `verdict.gen.yaml`. Negation patterns (`!pattern`) are not supported in v1. Hidden dot-directories (such as `.git`) are skipped unless explicitly named in the pattern, and only `.vd` files are matched. Matched files are deduplicated by canonical path and ordered lexicographically by normalized POSIX relative path so compilation, testing, and code generation are deterministic across operating systems. A `policy` / `program` configuration that matches zero `.vd` files is an error.
- **Merged program scope and AOT exclusion boundary:** All matched `.vd` files compile together into a single logical program (sharing `declare`, `const`, rules, facts, `@table` / `@context` mappings, `assume`, `@data_invariant`, `test`, and `verify` declarations). Top-level statement labels must remain unique across the combined program. AOT code generation excludes only `test` and `verify` blocks (and bare `assume` statements); any top-level facts, rules, or `@data_invariant` statements in a matched file are compiled into the production program.
- **Cross-file directives and scalar declarations:** `@profile(...)`, `@database(...)`, and file-wide `// @verdict:validate` pragmas apply program-wide and need only appear in one file. Repeating them across multiple files is permitted as long as every declaring file agrees; conflicting values across files are a validation error. Fact `declare` signatures union and deduplicate across files identically to single-file programs, whereas `const $name` and `declare $name` share the merged program scope and must be unique by name across all matched files.
- **Test, verification, and LSP discovery:** CLI test runners (`verdict test`) and language servers (`verdict lsp`) discover `verdict.gen.yaml` to assemble the full matched `.vd` file set, enabling separate test/verify files and cross-file symbol resolution (declarations, predicates, entity types, hover, go-to-definition, references, and whole-program diagnostics) with per-file source spans. In workspaces containing multiple configs or standalone files, the LSP binds an open `.vd` file to the nearest ancestor `verdict.gen.yaml` whose `policy` / `program` entries match that file, and falls back to single-file mode when no config matches.

## 3. Shared Authorization and Query Entries

### `authorize` (`Record<Resource, ResourceConfig>`)

Each key is a policy resource entity name matching `[A-Za-z][A-Za-z0-9_]*`.

| Field                  | Required | Type                | Description                                                                                                                              |
| ---------------------- | -------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `actions`              | Yes      | `"*"` \| `string[]` | `"*"` to generate all actions discovered from the policy for that resource, or a non-empty list of unique non-empty action strings.      |
| `operations`           | Yes      | `Operation[]`       | Non-empty list of unique operations from `authorize`, `enforce`, `enumerate`, `filter`, `sql.is_authorized`, `sql.authorized_ids`.       |
| `context`              | No       | `ContextModeMap`    | Per-resource `@context` mode overrides merged over the enclosing target's `context` map. Mutually exclusive with `context_combinations`. |
| `context_combinations` | No       | `ContextModeMap[]`  | Explicit allowed `@context` combinations for this resource. Mutually exclusive with `context`.                                           |

### `queries` (`QueryConfig[]`)

| Field                  | Required | Type                   | Description                                                                                                                                                                               |
| ---------------------- | -------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                 | Yes      | non-empty string       | Logical query name. Targets normalize names to host conventions (`camelCase` in TypeScript, exported `PascalCase` in Go, `snake_case` in Rust) and reject collisions after normalization. |
| `query`                | Yes      | non-empty string       | Verdict predicate expression to compile (for example, `can_view(user, doc)`).                                                                                                             |
| `mode`                 | Yes      | `"check"` \| `"query"` | `"check"` returns a boolean existence result; `"query"` returns matching rows/tuples.                                                                                                     |
| `inputs`               | No       | `string[]`             | Optional list of unique variable identifiers (`[A-Za-z][A-Za-z0-9_]*`) bound by callers as query inputs.                                                                                  |
| `context`              | No       | `ContextModeMap`       | Per-query `@context` mode overrides merged over the enclosing target's `context` map. Mutually exclusive with `context_combinations`.                                                     |
| `context_combinations` | No       | `ContextModeMap[]`     | Explicit allowed `@context` combinations for this query. Mutually exclusive with `context`.                                                                                               |

Each SDK target (`typescript`, `go`, `rust`) must resolve to at least one entry across `authorize` and `queries` (after applying root defaults).

## 4. `@context` Preconfiguration and SQL Specialization

Verdict's SQL planner accepts a per-predicate `contextModes` map whose values are `"dynamic"`, `"present"`, or `"absent"`. `verdict.gen.yaml` exposes this contract across AOT targets and inline SQL through two fields: `context` and `context_combinations`.

### Keys and modes (`ContextModeMap`)

- **Keys:** Either a bare predicate name (`^[a-z][a-zA-Z0-9_]*$`, applying to every declared `@context` overload of that predicate) or an arity-qualified name (`^[a-z][a-zA-Z0-9_]*/[1-3]$`, applying to that specific arity).
- **Values:**
  - **`dynamic` (default):** Callers may pass `0`, `1`, or `N` facts at runtime.
  - **`present`:** Callers always supply at least one fact (`>= 1`). Activates `@data_invariant` assumptions gated on that predicate during offline SQL compilation.
  - **`absent`:** Callers never supply facts for that predicate. Drops the request-time `unnest(...)` / `json_each(...)` producer from generated SQL and prunes dependent branches.
- **Validation:** Every key must match at least one `@context`-declared predicate in the policy. Unknown predicate names, invalid mode strings, or conflicting bare and `name/arity` modes for the same predicate/arity (for example, `scope: present` alongside `scope/1: absent`) are configuration errors.

### Inheritance and mutual exclusion

1. **`context` merges key-by-key** down the hierarchy:
   `root.context` -> `target.context` -> `authorize.<Resource>.context` / `queries[].context` / `sql.inline[].context`.
   Within one scope, `name/arity` takes precedence over a bare `name` from an ancestor scope; conflicting entries within the same map are rejected.
2. **`context` and `context_combinations` are mutually exclusive at the same scope.** Setting both keys on the same target, resource, or query is a configuration error.
3. **`context_combinations` replaces any ancestor `context_combinations`.** Each entry in `context_combinations` is a `ContextModeMap` whose omitted `@context` predicates inherit from the nearest ancestor `context` map (for example, `root.context` or `target.context`), or default to `"dynamic"` if no ancestor specifies them.
4. **Inline `sql:` targets accept `context` only.** Because a static `.sql` file cannot branch at runtime, `context_combinations` is not valid on `sql` or `sql.inline[]`.

### Normative expansion algorithm

All AOT generators (TypeScript, Go, Rust) must expand effective `@context` configurations for each operation (authorization resource or custom query) using the same deterministic procedure:

1. **Identify invariant-gating `@context` declarations ($G$):** Collect every `@context` declaration `(predicate, arity)` referenced in the premise or conclusion of at least one `@data_invariant` in the compiled policy.
2. **Collect seed maps:**
   - If the effective scope uses `context`, the seed list is `[resolvedContextMap]`.
   - If the effective scope uses `context_combinations`, the seed list is the non-empty list of resolved maps in declaration order.
3. **Expand each seed map:**
   - For every declared `@context` predicate/arity `(p, k)` in sorted canonical key order (`p/k`):
     - If the mode is `"present"` or `"absent"`, keep it fixed.
     - If the mode is `"dynamic"`:
       - When `sql_variants` is `"specialized"` **and** `(p, k)` is in $G$, branch over `["absent", "present"]` (forming the Cartesian product across all such predicates in the seed map).
       - Otherwise (either `(p, k)` is not in $G$, or `sql_variants` is `"shared"`), keep the mode `"dynamic"` (no split; 1 SQL template).
4. **Deduplicate deterministically:** Remove duplicate resulting mode maps while preserving deterministic lexicographic order over canonical `(p/k -> mode)` keys.
5. **Enforce `max_variants`:** Let $C$ be the number of deduplicated context combinations and $V$ be the number of actor/action/storage variants for the operation. If $C \times V > \text{max\_variants}$, fail code generation with an actionable diagnostic suggesting pinning `present`/`absent` modes, restricting `context_combinations`, increasing `max_variants`, or switching to `sql_variants: shared`.

### Generated client and runtime contract

For a given operation (or target when all operations share the same context config), let $S$ be its deduplicated expanded mode maps:

- **Always absent (`mode == "absent"` in every map in $S$):** Omit the predicate's SQL bind parameter and omit it from the generated client options/fields for that scope so callers cannot pass ignored facts.
- **Always present (`mode == "present"` in every map in $S$):** Compile with `contextModes[p/k] = "present"`. Generated clients must require the predicate (or fail fast before executing SQL if an empty list is passed at runtime).
- **Multiple combinations ($|S| > 1$):** Compile one SQL template per map in $S$ (using `templateOnly: true` and that map's `contextModes`) and dispatch at runtime using the presence bitmask (`facts.length > 0`) of the varying `@context` predicates. No separate method names are generated.
- **Disallowed runtime combinations:** When `context_combinations` restricts $S$ to a proper subset of all `absent`/`present` bitmasks, a runtime call supplying an unlisted combination must return or throw a structured error before executing SQL.

### Inline SQL (`sqlgen`) behavior

- Any `@context` predicate resolved to `"absent"` is passed to the planner as `contextModes[p/k] = "absent"` with no call-site argument required.
- Any reachable `@context` predicate resolved to `"present"` or `"dynamic"` must be supplied at the host SQL call site via named arguments (for example, `verdict.is_authorized(User($1), 'read', Document(d.id), tenant_scope => $2::uuid[])`). Unbound reachable `@context` predicates produce a diagnostic with `file:line:col`.

## 5. Target Specifications

### 5.1 TypeScript (`typescript`)

Accepts a single object or a non-empty list of objects.

| Field                  | Default                   | Type                                     | Description                                                                                     |
| ---------------------- | ------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `out`                  | `"src/generated/verdict"` | non-empty string                         | Output directory for generated TypeScript files.                                                |
| `id_types`             | `"raw"`                   | `"raw"` \| `"branded"`                   | Emit plain primitive IDs or branded entity ID types.                                            |
| `integer_mode`         | `"bigint"`                | `"bigint"` \| `"number"` \| `"adaptive"` | Generated TypeScript representation for `int` values.                                           |
| `sql_variants`         | `"specialized"`           | `"specialized"` \| `"shared"`            | Specialize SQL per actor/action/invariant-gating context combination, or emit shared templates. |
| `max_variants`         | `64`                      | integer (`>= 1`)                         | Upper bound on generated SQL variants per resource or query.                                    |
| `sql_comments`         | `false`                   | boolean                                  | Preserve rule provenance comments in generated SQL.                                             |
| `defensive_collation`  | `false`                   | boolean                                  | Emit explicit `COLLATE "C"` on text comparisons.                                                |
| `use_search_path`      | `false`                   | boolean                                  | Qualify mapped tables using `search_path` instead of explicit schemas.                          |
| `emit_test_fake`       | `false`                   | boolean                                  | Emit an in-memory typed test fake alongside the client.                                         |
| `authorize`            | _(root)_                  | `Record<Resource, ResourceConfig>`       | Overrides root `authorize` when specified.                                                      |
| `queries`              | _(root)_                  | `QueryConfig[]`                          | Overrides root `queries` when specified.                                                        |
| `context`              | _(root)_                  | `ContextModeMap`                         | Target-level `@context` overrides. Mutually exclusive with `context_combinations`.              |
| `context_combinations` | —                         | `ContextModeMap[]`                       | Explicit allowed `@context` combinations. Mutually exclusive with `context`.                    |

### 5.2 Go (`go`)

Accepts a single object or a non-empty list of objects. Normalized `out` paths must be unique across all `go` targets.

| Field                  | Default              | Type                                                | Description                                                                                                                    |
| ---------------------- | -------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `package`              | `"verdict"`          | Go identifier                                       | Generated Go package name (cannot be a Go keyword).                                                                            |
| `out`                  | `"internal/verdict"` | non-empty string                                    | Output directory for generated Go files.                                                                                       |
| `driver`               | `"pgx/v5"`           | `"pgx/v5"` \| `"stdsql"` \| `"adapter"` \| `"none"` | Database driver binding. `driver: none` emits SQL helpers only and rejects `queries` and non-`sql.*` authorization operations. |
| `uuid_type`            | `"google/uuid"`      | `"google/uuid"` \| `"pgtype"` \| `"string"`         | Go type for `uuid` columns.                                                                                                    |
| `id_types`             | `"raw"`              | `"raw"` \| `"newtype"`                              | Emit raw ID types or distinct Go defined types per entity.                                                                     |
| `sql_variants`         | `"specialized"`      | `"specialized"` \| `"shared"`                       | SQL variant specialization mode.                                                                                               |
| `max_variants`         | `64`                 | integer (`>= 1`)                                    | Upper bound on generated SQL variants per resource or query.                                                                   |
| `sql_comments`         | `false`              | boolean                                             | Preserve rule provenance comments in generated SQL.                                                                            |
| `defensive_collation`  | `false`              | boolean                                             | Emit explicit `COLLATE "C"` on text comparisons.                                                                               |
| `use_search_path`      | `false`              | boolean                                             | Qualify mapped tables using `search_path`.                                                                                     |
| `emit_test_fake`       | `false`              | boolean                                             | Emit a typed test fake package.                                                                                                |
| `test_package`         | `"fake" + package`   | Go identifier                                       | Go package name for the generated test fake (cannot be a Go keyword).                                                          |
| `authorize`            | _(root)_             | `Record<Resource, ResourceConfig>`                  | Overrides root `authorize` when specified.                                                                                     |
| `queries`              | _(root)_             | `QueryConfig[]`                                     | Overrides root `queries` when specified.                                                                                       |
| `context`              | _(root)_             | `ContextModeMap`                                    | Target-level `@context` overrides. Mutually exclusive with `context_combinations`.                                             |
| `context_combinations` | —                    | `ContextModeMap[]`                                  | Explicit allowed `@context` combinations. Mutually exclusive with `context`.                                                   |

### 5.3 Rust (`rust`)

Accepts a single object or a non-empty list of objects (consumed by `useverdict-build`).

| Field                  | Default                 | Type                               | Description                                                                                                      |
| ---------------------- | ----------------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `out`                  | `"$OUT_DIR/verdict.rs"` | non-empty string                   | Optional output path for generated Rust source.                                                                  |
| `sql_variants`         | `"specialized"`         | `"specialized"` \| `"shared"`      | SQL variant specialization mode (`useverdict-build` may also accept standalone `mode` as a legacy alias).        |
| `max_variants`         | `64`                    | integer (`>= 1`)                   | Upper bound on generated SQL variants per resource or query.                                                     |
| `sql_comments`         | `false`                 | boolean                            | Preserve rule provenance comments in generated SQL.                                                              |
| `defensive_collation`  | `false`                 | boolean                            | Emit explicit `COLLATE "C"` on text comparisons.                                                                 |
| `use_search_path`      | `false`                 | boolean                            | Qualify mapped tables using `search_path`.                                                                       |
| `emit_test_fake`       | `false`                 | boolean                            | Emit `FakeVerdict` alongside `Verdict`.                                                                          |
| `actions`              | —                       | `string[]`                         | Optional explicit action list for variable-action `allow` rules when `authorize` is not enumerated per resource. |
| `authorize`            | _(root)_                | `Record<Resource, ResourceConfig>` | Overrides root `authorize` when specified.                                                                       |
| `queries`              | _(root)_                | `QueryConfig[]`                    | Overrides root `queries` when specified.                                                                         |
| `context`              | _(root)_                | `ContextModeMap`                   | Target-level `@context` overrides. Mutually exclusive with `context_combinations`.                               |
| `context_combinations` | —                       | `ContextModeMap[]`                 | Explicit allowed `@context` combinations. Mutually exclusive with `context`.                                     |

### 5.4 Inline SQL (`sql`)

| Field                 | Required | Default  | Type                                         | Description                                                                                                     |
| --------------------- | -------- | -------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `inline`              | Yes      | —        | `SqlInlineEntry[]`                           | Non-empty list of `{ src, out, context? }` template mappings. `src` and `out` must be non-empty distinct paths. |
| `lint`                | No       | —        | `Record<string, "error" \| "warn" \| "off">` | Per-rule SQL composition lint severity overrides.                                                               |
| `sql_comments`        | No       | `false`  | boolean                                      | Preserve rule provenance comments in expanded SQL.                                                              |
| `defensive_collation` | No       | `false`  | boolean                                      | Emit explicit `COLLATE "C"` on text comparisons.                                                                |
| `use_search_path`     | No       | `false`  | boolean                                      | Qualify mapped tables using `search_path`.                                                                      |
| `context`             | No       | _(root)_ | `ContextModeMap`                             | Target-level `@context` overrides for inline SQL expansion.                                                     |

Each `sql.inline[]` entry accepts:

| Field     | Required | Type             | Description                                                                                          |
| --------- | -------- | ---------------- | ---------------------------------------------------------------------------------------------------- |
| `src`     | Yes      | non-empty string | Input `.sql` template containing `verdict.is_authorized(...)` / `verdict.authorized_ids(...)` calls. |
| `out`     | Yes      | non-empty string | Output expanded `.sql` path.                                                                         |
| `context` | No       | `ContextModeMap` | Per-file `@context` overrides merged over `sql.context`.                                             |

## 6. Examples

### Paired targets vs. single-client `context_combinations`

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/useverdict/verdict-conformance/main/spec/verdict.gen.schema.json
version: 1
program:
  - ./policy/schema.vd
  - ./policy/rules/**/*.vd

authorize:
  Document:
    actions: ["read", "edit"]
    operations: ["authorize", "enforce", "enumerate", "filter"]

context:
  request_tag: absent

typescript:
  # Single client with explicit allowed combinations (3 templates instead of 2^2 = 4)
  - out: ./src/generated/auth
    sql_variants: specialized
    max_variants: 64
    context_combinations:
      - { tenant_scope: present, impersonator: dynamic }
      - { tenant_scope: absent, impersonator: absent }

go:
  # Paired targets: 1 SQL template each with distinct compile-time signatures
  - package: authapp
    out: ./internal/authapp
    context:
      tenant_scope: present
      impersonator: absent
  - package: authworker
    out: ./internal/authworker
    context:
      tenant_scope: absent
      impersonator: absent

sql:
  context:
    tenant_scope: present
    impersonator: absent
  inline:
    - src: ./queries/documents.verdict.sql
      out: ./queries/documents.gen.sql
    - src: ./queries/worker.verdict.sql
      out: ./queries/worker.gen.sql
      context:
        tenant_scope: absent
```

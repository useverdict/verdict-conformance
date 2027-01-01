# Verdict Language Specification (`.vd`)

Normative specification for the Verdict (`.vd`) logic language. The formal grammar is defined in [verdict.ebnf](verdict.ebnf).

## 1. Lexical Rules and Type System

### Lexical conventions

- **Comments:** `//` starts a line comment extending to the next newline. Block comments (`/* ... */`) are not supported.
- **Semicolons:** Statements conventionally end with `;`. The parser accepts adjacent statements without trailing semicolons where unambiguous; `@database` and `@profile` accept an optional trailing `;`, while `declare $name`, `const $name`, `let $name`, and `@data_invariant` require a trailing `;`.
- **Identifiers:** Predicates, variables, and labels begin with a lowercase ASCII letter (`[a-z][a-zA-Z0-9_]*`). Entity types use `PascalCase` (`[A-Z][a-zA-Z0-9_]*`).
- **Keywords:** `if`, `and`, `or`, `not`, `true`, and `false` are reserved everywhere. Contextual keywords (`declare`, `const`, `let`, `test`, `assert`, `commit`, `delete`, `query`, `verify`, `assume`, `equals`, `contains`, `null`) remain valid as predicate names or labels where unambiguous.
- **Tags:** `#key` or `#key:value` with no whitespace around `#` or `:`. Keys match `[a-zA-Z_][a-zA-Z0-9_-]*`; unquoted values match `[a-zA-Z0-9_.-]+`, and quoted values use standard string escapes. Letter-prefixed tags (`#[a-zA-Z][a-zA-Z0-9_-]*`, including `#policy` and `#program`) are unreserved ordinary user tags. Underscore-prefixed tags (`#_[a-zA-Z0-9_-]*`) are syntactically valid and reserved for host metadata and protection (for example, `#_program`). `@tag(...)` headers take one or more comma-separated tags (`@tag(#a, #b)`), whereas postfix tags on clauses and inserts are whitespace-separated (`#a #b`).
- **Labels:** Every statement and block accepts an optional `label:` prefix after any leading annotations (`@table`, `@primary_key`, `@where`, `@context`, `@data_invariant`); `@database`, `@profile`, and `@tag` blocks are unlabeled. Labels must be unique within their enclosing block scope (`root`, `test`, `verify`, `commit`, or `query`), and `@tag(...) { ... }` blocks share the enclosing block's label scope. Labels serve as query output keys on `query` blocks and `<pred>?` statements, set `id` and `label` on `assume` and `@data_invariant` statements, attach provenance metadata to rules and facts, and act as validated no-ops on all other statements and blocks.

### Value types

Verdict is strictly typed with **zero implicit type coercion**. `User:123`, `123`, `"123"`, `true`, and `1` are distinct values that never unify or compare equal.

| Type              | Syntax                                  | Semantics                                                                                                                                                                                                                                           |
| ----------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Identity**      | `User:alice`, `Doc:42`, `User:"a@b.co"` | Pairs a `PascalCase` entity type with an opaque UTF-8 string ID. Unquoted IDs accept identifier or integer tokens; quoted IDs use string escaping.                                                                                                  |
| **`string`**      | `"read"`, `"line\n"`                    | Double-quoted UTF-8 text. Supports `\"`, `\\`, `\n`, `\r`, `\t`, and `\uXXXX`. Raw control characters below `U+0020` and lone UTF-16 surrogates are invalid; high surrogates (`\uD800`–`\uDBFF`) must pair with low surrogates (`\uDC00`–`\uDFFF`). |
| **`int`**         | `0`, `42`, `-9223372036854775808`       | Signed 64-bit integer (`i64`). Floating-point literals are not supported.                                                                                                                                                                           |
| **`boolean`**     | `true`, `false`                         | Two-valued boolean distinct from integers and strings.                                                                                                                                                                                              |
| **`timestamptz`** | `"2026-01-01T00:00:00Z"`                | UTC RFC 3339 timestamp with microsecond precision (typed by declaration or qualifier).                                                                                                                                                              |

### Reserved type spellings

The canonical primitive names are `int`, `string`, `boolean`, and `timestamptz`. The spellings `Int`, `Integer`, `integer`, `Number`, `number`, `String`, `Boolean`, `Bool`, and `bool` are reserved and rejected as entity types or type aliases.

### Wildcards and single-use variables

- **`_` and `_: Type` (wildcards):** Valid as whole predicate arguments only (invalid in comparisons and attribute access). Each `_` matches independently; in a rule head, `_` accepts the value supplied by a concrete check; on database-mapped columns, `_` requires a non-`NULL` value.
- **`_name` (underscore-prefixed variables):** Retains ordinary variable semantics while signaling an intentionally unused binding. Validators suppress singleton-variable and unsafe-head-variable warnings for single-use `_name` variables and report `used-underscore-variable` if `_name` is referenced more than once or used in a comparison or attribute access.

## 2. Surface Desugaring and Static Semantics

### Dot-attribute access

In rule bodies, `var.attr` desugars to `has_attribute(var, "attr", fresh_var)`, where `fresh_var` is a fresh variable scoped to the enclosing conjunction or branch. Each syntactic occurrence of `var.attr` introduces a distinct variable:

```verdict
// Bind once to compare the same attribute value multiple times:
eligible(u: User) if age = u.age and age >= 18 and age < 65;
```

### Constants and runtime globals

Verdict defines **no built-in `$` global names**; every `$name` must be declared explicitly.

- **`const $name = literal;`** inlines a ground scalar literal (`Identity`, `string`, `int`, or `boolean`) at compile time. Supplying a `const` name in request-time bindings is an error.
- **`declare $name: type;`** declares a request-time scalar parameter (`int`, `string`, `boolean`, `timestamptz`, or an entity type). Omitting a binding for `$name` fails at query time **only if `$name` is reachable** from the queried predicate.

### Predicate overloading

Every predicate has arity 1, 2, or 3. Predicates are identified by `(name, arity)`: `member/1` and `member/2` are distinct predicates. A predicate name may also carry multiple `declare` signatures with distinct argument types; `declare` arguments accept optional documentation names (`name: Type` or `_name: Type`) that do not affect predicate signatures or types. Rules and queries unify against compatible signatures without coercing types. Multiple rules for the same predicate are additive (`or` alternatives), and rule order does not affect semantics.

### Operators, safety, and stratification

Operator precedence from highest to lowest:

1. Comparisons (non-associative): `=`, `!=`, `<`, `<=`, `>`, `>=` (equivalent functional forms: `eq`, `neq`, `lt`, `lte`, `gt`, `gte`).
2. Prefix `not` (right-recursive; `not not p(x)` cancels).
3. `and`.
4. `or`.

Parentheses `( ... )` override precedence. `=` unifies operands and may bind an unbound variable. `!=`, `<`, `<=`, `>`, and `>=` require bound operands. Ordering comparisons (`<`, `<=`, `>`, `>=`) between mismatched primitive types evaluate to `false`; ordering comparisons on identities are invalid.

- **Range restriction:** Bodyless clauses containing variables are invalid. Every named variable in a rule head or negated atom must be bound by a positive atom or equality in the same branch.
- **Stratification:** All recursion must be stratified; no predicate may depend negatively on itself through any cycle of rules.
- **Type qualifiers:** Optional `var: Type` qualifiers constrain matches without coercing values. Multiple qualifiers for the same variable within a scope must agree.

### Profiles (`@profile`)

A file may declare `@profile("authorization")` or `@profile("general")` at most once at root scope. If a host caller specifies a profile that disagrees with `@profile(...)`, validation fails with `profile-mismatch`.

- **`authorization` (default for declarative programs and headerless inline-test files):**
  - Synthesizes `authorize(u, a, r) if allow(u, a, r) and not deny(u, a, r)`.
  - `authorize` is reserved (disallowed in rule heads, bodies, static facts, and `declare`).
  - `allow` and `deny` are terminal (disallowed in rule bodies).
  - Default negation mode is `fact_only`: `not pred(...)` may negate only a base fact predicate with no derivation rules (negated comparisons and compound expressions are rejected).
- **`general` (default for scripts with top-level imperative statements and no `@database`):**
  - `authorize`, `allow`, and `deny` are ordinary user predicates.
  - Default negation mode is `unrestricted` (arbitrary stratified negation).

Tooling comments (`// @verdict:validate negation=fact_only|unrestricted strict_arity=warn|off mode=program|script`) may override validation diagnostics; each option key may appear at most once.

## 3. Two-Phase Directive and Host-Mode Matrix

Verdict frontends process source in two phases:

1. **Universal parse:** Parse the full grammar in [verdict.ebnf](verdict.ebnf) regardless of host mode.
2. **Mode validation:** Enforce, accept and ignore, or reject each construct according to the active host mode.

| Construct                                                                               | Mapped Program (SQL)                          | Managed Store / Script (`vdrt`)                                              | Inline Test (`verdict test`)                              |
| --------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------- |
| `@tag(...) { ... }` and postfix `#tag`                                                  | Accept & ignore                               | Enforce (tuple/rule tag metadata)                                            | Enforce (tuple/rule tag metadata)                         |
| `@database`, `@table`, `@primary_key`, `@where`                                         | Enforce                                       | Reject by default; accept & ignore when `ignoreDatabaseDirectives` is `true` | Use `declare` types; ignore physical columns & `@where`   |
| `@context`                                                                              | Enforce (per-request facts)                   | Enforce (per-request facts)                                                  | Enforce (test-supplied facts)                             |
| `@data_invariant`                                                                       | Enforce & expose in `describe.dataInvariants` | Enforce & expose in `describe.dataInvariants`                                | Enforce & expose in `describe.dataInvariants`             |
| `test "..." { ... }`                                                                    | Accept & ignore (skip)                        | Accept & ignore (skip in program load)                                       | Execute                                                   |
| `verify "..." { ... }`, bare `assume`                                                   | Accept & ignore (skip)                        | Accept & ignore (skip)                                                       | Accept & ignore (skip unless verifier enabled)            |
| Root imperative statements (`commit`, `delete`, `let`, `query {}`, `<pred>?`, `assert`) | Reject                                        | Reject in program-only load; execute sequentially in script mode             | Reject at root; execute sequentially inside `test` blocks |

### Mapping, filter, and tag-block semantics

- **`@database("postgres" | "sqlite")`** appears at most once at root scope and selects the target SQL dialect.
- **`@table("table", col: "sql_type", ...)`** maps physical columns left-to-right to the following `declare` arguments. Concrete literals in `declare` filter their column by equality. Multiple `@table` declarations for the same predicate union their rows. Duplicate physical rows are deduplicated under set semantics; rows with `NULL` in any mapped argument column are excluded.
- **`@primary_key("col")`** names one mapped column as the table's unique key (at most once per `@table`).
- **`@where(expr)`** filters source rows (at most once per `@table`). Supports `==`, `!=`, `<`, `<=`, `>`, `>=`, `null`, scalar literals, `const` globals, `and` (higher precedence), `or`, and parentheses. Non-null comparisons exclude rows where the column is `NULL`. Runtime `declare $global` variables are forbidden in `@where`.
- **`@tag(#a, #b) { ... }`** takes one or more comma-separated tags in its header and applies them to every enclosed rule and fact, unioning with nested `@tag` blocks and whitespace-separated postfix tags. Each distinct `(key, value)` pair appears once, sorted by key then value. Declarations inside `@tag` remain visible outside the block; `@database`, `@profile`, and `@data_invariant` remain root-only.

| Physical column type                  | PostgreSQL | SQLite        | Compatible logical types             |
| ------------------------------------- | ---------- | ------------- | ------------------------------------ |
| `"text"`, `"varchar"`                 | Yes        | `"text"` only | Identity, `string`                   |
| `"uuid"`                              | Yes        | No            | Identity, `string`                   |
| `"integer"`                           | Yes        | Yes           | `int`                                |
| `"bigint"`                            | Yes        | No            | `int`                                |
| `"boolean"`                           | Yes        | Yes           | `boolean`                            |
| `"timestamptz"`                       | Yes        | No            | `timestamptz`                        |
| `"timestamptz:s"`, `"timestamptz:ms"` | Yes        | No            | `int` (Unix seconds or milliseconds) |

### Data invariants (`@data_invariant`)

`@data_invariant` declares an integrity guarantee over base facts that all host modes validate and expose in `describe.dataInvariants`:

- **Placement and syntax:** Valid only at root scope (rejected inside `@tag`, `test`, `verify`, `commit`, and `query` blocks). Accepts an optional rationale string `@data_invariant("...")` and an optional `label:` prefix before `assume`, forbids postfix `#tag`s, and requires a trailing `;`.
- **Identity and labeling:** A single 1-based ordinal counter `k` advances across all root-level `assume` statements (both `@data_invariant` and bare root `assume`). An unlabeled `@data_invariant` receives `id` `"#assume_<k>"` and omits `label`; a labeled `@data_invariant` uses its label for both `id` and `label`.
- **Conclusion polarity and shape:** Leading `not` keywords determine polarity by parity (even count cancels to positive; odd count is negated). A positive conclusion must be a single atom and **requires** an `if BodyExpr` premise. A negated conclusion may be a single atom or a conjunction of atoms (`not p(x)` or `not (p(x) and q(x))`), with `if BodyExpr` optional. Even `not` prefixes (`not not ...`) cancel by parity inside invariant conclusions, including nested parenthesized atoms and conjunction items (e.g., `not (p(x) and not not q(x))` is accepted), whereas disjunction (`or`) and any odd inner `not` inside the conclusion (e.g., `not (p(x) and not q(x))`) are rejected.
- **Predicate and global restrictions:** Every predicate in the premise or conclusion must be a declared base fact predicate (including `@context` predicates) with no derivation rules; undeclared and derived predicates are rejected. Under the `authorization` profile, `allow`, `deny`, and `authorize` are rejected. `const` globals are permitted and inlined; runtime `declare $global` variables are rejected.
- **Range restriction, typing, and ordering:** In positive invariants and negated invariants with an `if` premise, every named variable must be bound by the premise; in premiseless negated invariants, variables must be bound within the negated conclusion. Every atom and comparison must type-check against at least one compatible declared predicate signature, with matching types on both sides of comparisons and consistent variable qualifiers. Ordering comparisons (`<`, `<=`, `>`, `>=`) on entity identities are rejected.
- **`describe.dataInvariants` metadata:** Each validated invariant is emitted with `id`, optional `label` (omitted when unlabeled), `rule` (canonical rendered `assume ... [if ...]` form), optional `rationale` (omitted when absent), `predicates` (sorted unique referenced predicate names), and `contextPredicates` (sorted unique referenced `@context` predicate names).
- **Guarded semantic contract:** When input facts satisfy all declared invariants, query and authorization results are guaranteed to match core Verdict deductive semantics. When input facts violate an invariant, query and authorization results are unconstrained, and execution remains error-free.

## 4. Stateful Managed Store (`vdrt`) Transition Semantics

Scripts and inline tests execute against an in-memory managed fact store with deterministic state transitions.

### Logical assertions and host-protected base programs

The managed store holds logical assertions (ground facts and derived rules) that are either mutable or host-protected:

- **Standalone scripts and inline tests (`vdrt`, `verdict test`):** All untagged assertions and all assertions carrying letter-prefixed user tags (`#[a-zA-Z][a-zA-Z0-9_-]*`, including `#policy` and `#program`) are mutable.
- **Host-protected base programs:** A host that loads a separate base program or store snapshot may protect those base assertions from `delete` and reserve underscore-prefixed tags (`#_[a-zA-Z0-9_-]*`, such as `#_program`) for host metadata and protection on external mutations and `delete` selectors.

### `commit { ... }` blocks

1. **Upfront validation:** All statements in a `commit` block are validated before any state change occurs; an invalid statement aborts the entire block with no partial effect.
2. **Delete-before-insert ordering:** Within a `commit` block, **all `delete` statements execute before all inserts**, regardless of textual order.

```verdict
commit {
  delete #sync:okta;
  @tag(#sync:okta) {
    member(User:alice, Group:eng);
  }
}
```

### `delete` matching and tag removal

A `delete` statement accepts at most one `#tag`, removes mutable (non-protected) assertions according to its form, and never removes host-protected base facts or rules:

- **Unfiltered pattern (`delete pred(p1, ...);`):** Deletes all matching mutable (non-protected) facts (whether untagged or carrying user tags), leaving matching host-protected facts intact.
- **Tag-only (`delete #tag;`):** Deletes mutable (non-protected) facts **and rules** tagged solely with `#tag`.
- **Filtered pattern (`delete pred(p1, ...) #tag;`):** Deletes all matching mutable (non-protected) facts that are solely tagged with `#tag`.
- **Pattern matching:** Arguments may be exact literals, `$global` references, `_` or `_: Type` wildcards, or named variables (`x`, `x: Type`). Repeated named variables unify equal typed values: `delete rel(x: User, x);` matches only reflexive tuples where both arguments hold the same `User` identity.
- **Host-defined storage representation:** Whether physical storage uses a duplicated or coalesced row representation (and the behavior of `delete` on overlapping multi-tag assertions or duplicate assertions across tags) is host-defined.

### `query { ... }` and `let` snapshot scoping

A `query { ... }` block executes as an atomic, read-only snapshot over the current store state:

- Mutations (`commit`, `delete`) and nested `query` blocks are rejected inside `query { ... }`.
- Ground facts asserted inside `query { ... }` and inner `let $name = literal;` bindings are scoped to that block and **revert automatically on block exit**.
- Queries (`pred(arg, ?out)?;`) project `?var` demand variables into result bindings. Assertions (`assert [not] pred(...) [(equals | contains) { ... }];`) verify existence, non-existence, exact set equality, or subset containment against the current snapshot.

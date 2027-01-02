# `@useverdict/oracle`

`@useverdict/oracle` is a compact, straightforward, dependency-free TypeScript reference oracle for Verdict policy semantics. It implements naive stratified least-fixed-point evaluation and in-memory physical table projection with zero imports from Verdict compilers, parsers, or database drivers.

In [`useverdict/verdict-conformance`](https://github.com/useverdict/verdict-conformance), `@useverdict/oracle` is cross-checked continuously against the Lean 4 `verdict-spec` executable specification and 64-bit Soufflé in the Oracle Triad campaign before every npm release. That Triad certification allows [`@useverdict/conformance`](../conformance/README.md) to embed `@useverdict/oracle` as a portable, zero-dependency reference evaluator for pull request and `main`-branch conformance gates in Verdict's Go and TypeScript SDK repositories.

## Programmatic use

`evaluateBundle` validates and synchronously evaluates a v1 `SemanticBundle`, returning one `RequestResult` per request. `validateSemanticBundle` validates an unknown payload and narrows its TypeScript type without running evaluation. `verifyProofWitness` validates a `prove` goal against the bundle and request, checks `witness.value` against the full stratified closure, and replays ordered positive derivation steps against base facts, context facts, and positive rule branches.

```ts
import { evaluateBundle, validateSemanticBundle, verifyProofWitness } from "@useverdict/oracle";

const payload: unknown = JSON.parse(rawJson);
validateSemanticBundle(payload);

const results = evaluateBundle(payload);
```

For `verifyProofWitness(bundle, request, goal, witness)`:

- A negative decision (`witness.value === false`) requires `steps: []`.
- A positive decision (`witness.value === true`) accepts `steps: []` only when `goal` is not positively derivable without negation.
- Otherwise, each step in `witness.steps` must be a base fact, context fact, or head of a positive rule branch enabled by earlier steps, and `goal` must appear in `witness.steps`.

All v1 wire types (`SemanticBundle`, `ScriptBundle`, `ScriptStep`, `GroundValue`, `ProveOperation`, `ProofWitness`, `RequestResult`, `OperationResult`, `WorkerRequest`, `WorkerResponse`) are exported from the package root. Signed 64-bit integers and timestamp epoch microseconds are encoded as decimal strings on the wire so values outside JavaScript's `Number.MAX_SAFE_INTEGER` don't lose precision.

### Stateful `ScriptBundle` evaluation

A v1 `ScriptBundle` (`{ version: 1, seed: string, steps: ScriptStep[], renderedScriptVd?: string }`) models a sequence of stateful steps evaluated in order:

- `setPolicy` (`{ kind: "setPolicy", policy: SemanticBundle, mutableRules?: { rule: RuleAst, tags: string[] }[] }`): Loads or replaces the active host-protected base program and its initial state (rendered under `#_program` in `renderedScriptVd`), optionally registering mutable (non-protected) `mutableRules` alongside `policy`. Policy swaps preserve existing mutable rules, and reserved underscore-prefixed `#_*` tags are rejected on `mutableRules`.
- `mutate` (`{ kind: "mutate", inserts, deletes }`): Inserts and deletes mutable assertions in the active script state, rejecting reserved underscore-prefixed `#_*` tags on inserts and delete selectors. Each delete accepts at most one tag; tag-only deletes remove that tag's user ownership from mutable (non-protected) facts and rules without removing host-protected base assertions.
- `letGlobal` (`{ kind: "letGlobal", name, value }`): Sets or updates a script-level runtime global binding.
- `evaluate` (`{ kind: "evaluate", id, operations, contextFacts?, runtimeBindings? }`): Evaluates `operations` against the current policy, mutated state, and merged global/request bindings, returning one `RequestResult`.

Evaluating a `ScriptBundle` returns `RequestResult[]` for `evaluate` steps only, in execution order.

## Evaluated semantics

- **Stratified deduction:** Evaluates positive recursion, stratified negation, conjunctions, disjunctions, wildcards, and equality bindings to a finite least fixed point. In general-profile bundles, declared `fact` predicates may also head helper rules. The default profile is `authorization`. Each request needs bindings only for globals referenced by rules reachable from its operations.
- **Physical table projection:** Applies table filters in memory, drops rows with `NULL` or missing mapped columns, projects typed entity identities, and deduplicates projected facts.
- **Stateful scripts:** Sequentially executes `ScriptBundle` steps (`setPolicy`, `mutate`, `letGlobal`, `evaluate`) and emits `RequestResult` entries for `evaluate` steps only.
- **Authorization and isolation:** Enforces default-deny with explicit deny dominance, computing an isolated closure per request from its runtime bindings and context facts.
- **Canonical ordering:** Sorts and deduplicates set-valued results (numeric order for 64-bit integers and timestamps, UTF-8 byte order for strings). `filter` preserves input candidate order and duplicates.
- **Strict validation:** Rejects undeclared references, unsafe rules, mismatched operand types, invalid global bindings, ineligible context facts, malformed B-tree `indexes` metadata on `physicalTables`, invalid physical column-type or entity-cell mappings (entity/`string` columns must be `text`/`varchar`/`uuid`, `int` columns must be `integer`/`bigint`/`timestamptz:s`/`timestamptz:ms`, non-null entity cells must be `string` or `identity`), invalid `prove` or paired `sql.exists` fields, and unstratifiable negation before evaluation.

Supported request operations:

| Operation `kind` | Result `kind`        | Behavior                                                                                                                                                                         |
| ---------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize`      | `boolean`            | `true` if an allow tuple is derived and no matching deny tuple is derived                                                                                                        |
| `enumerate`      | `values`             | Canonical set of authorized resources of the requested entity type                                                                                                               |
| `filter`         | `values`             | Authorized subset of input candidates, preserving input order and duplicates                                                                                                     |
| `sql.exists`     | `values` or `tuples` | Canonical set of authorized members from `candidateDomain`, or canonical `[actor, resource, ...bools]` tuples when paired `pairs` (and optional `fragments`) are set             |
| `sql.enumerate`  | `values`             | Canonical set of authorized members from `candidateDomain` of the requested entity type                                                                                          |
| `prove`          | `boolean` (`proof`)  | `evaluateBundle` returns `boolean` membership of the bound fact in the derived closure; callers verify worker `ProofWitness` (`kind: "proof"`) results with `verifyProofWitness` |
| `query`          | `tuples`             | Canonical set of tuples projected onto the operation's free variables                                                                                                            |

## Worker protocol (`--stdio`)

Build the package and start the persistent line-delimited JSON worker:

```sh
pnpm --filter @useverdict/oracle build
node packages/oracle/dist/cli.js --stdio
```

When installed as a package, the same worker is exposed as `verdict-oracle --stdio`.

Each input line is a `WorkerRequest` or `ScriptWorkerRequest` containing either a v1 `SemanticBundle` (`bundle`) or a v1 `ScriptBundle` (`scriptBundle`):

```json
{ "id": "req-1", "bundle": { "version": 1, "...": "v1 SemanticBundle fields" } }
{ "id": "req-2", "scriptBundle": { "version": 1, "seed": "script-1", "steps": [] } }
```

Each output line is a `WorkerResponse`:

```json
{ "id": "req-1", "ok": true, "requests": [] }
```

For `scriptBundle` requests, `requests` contains one `RequestResult` per `evaluate` step in execution order (`setPolicy`, `mutate`, and `letGlobal` steps do not emit `RequestResult` entries).

On validation or protocol errors, the worker emits `{"id":"req-1","ok":false,"error":{"code":"...","message":"..."}}` and continues processing subsequent lines.

## License

Licensed under Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Data invariants

Set `SemanticBundle.dataInvariants` to the validated declarations from the policy. An omitted list means no invariants. Use `holdsDataInvariants(bundle, request)` to check the request's projected facts and context. An invariant is inactive when any referenced context predicate has no request facts.

`verifyGuardedResults(bundle, results)` checks exact results on satisfying requests and result shapes and types on stale data. The stdio worker emits `proof` results for `prove`. Use `verifyProofWitness` to replay their steps. Each `assumedBy` ID must identify an active declaration with matching metadata in `assumptions`. Omit `assumptions` when there are no citations.

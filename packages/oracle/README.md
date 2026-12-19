# @useverdict/oracle

Evaluate Verdict semantic bundles directly in TypeScript to obtain reference answers for conformance tests. The oracle computes a stratified least fixed point over finite sets of facts and supports nullable table projection, authorization, enumeration, filtering, and queries.

## Programmatic use

```ts
import { evaluateBundle, validateSemanticBundle } from "@useverdict/oracle";

const bundle: unknown = JSON.parse(bundleJson);
validateSemanticBundle(bundle);
const requests = evaluateBundle(bundle);
```

Each request receives its own runtime bindings and context facts. Authorization requires a matching allow tuple and the absence of a matching deny tuple. Set results use canonical typed ordering, while filtering preserves the order and multiplicity of authorized candidates.

The version 1 wire types are exported from the package. Integers and timestamp epoch microseconds use signed 64-bit decimal strings. The bundle's structured rules and facts are the inputs to evaluation.

## Worker protocol

Build the package with `pnpm --filter @useverdict/oracle build` and run:

```sh
node packages/oracle/dist/cli.js --stdio
```

Send one JSON object conforming to `WorkerRequest` per line with an ID and a semantic bundle. The worker writes one `WorkerResponse` per line, containing the same ID and either request results or a structured error. Validation errors throw in the programmatic API.

The package is licensed under Apache-2.0.

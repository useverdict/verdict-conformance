import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { canonicalizeGroundValue, uniqueTuples, validateSemanticBundle } from "@useverdict/oracle";
import type {
  BundleOperation,
  BundleRequest,
  GroundValue,
  OperationResult,
  RequestResult,
  SemanticBundle,
} from "@useverdict/oracle";
import { authorization, translateBundle, valueType } from "./translate.js";
import type { BundleTranslation, Values } from "./translate.js";

const execFileAsync = promisify(execFile);
const verifiedExecutables = new Set<string>();

function resolveSouffleExecutable(): string {
  const executable =
    process.env.SOUFFLE_BIN ??
    [join(homedir(), ".local/bin/souffle"), "/usr/local/bin/souffle"].find(existsSync) ??
    "souffle";
  if (!verifiedExecutables.has(executable)) {
    const version = execFileSync(executable, ["--version"], { encoding: "utf8" });
    if (!/64bit Domain|Word size: 64 bits/.test(version))
      throw new Error("Soufflé must support 64bit Domain");
    verifiedExecutables.add(executable);
  }
  return executable;
}

function parseCsvOutput(output: string, arity: number): number[][] {
  if (output === "") return [];
  if (arity === 0) return [[]];
  return output
    .trimEnd()
    .split("\n")
    .map((line) => line.split("\t").map(Number));
}

function decodeRequest(
  request: BundleRequest,
  tuples: Map<string | typeof authorization, number[][]>,
  values: Values,
): RequestResult {
  return {
    id: request.id,
    operations: request.operations.map((operation) => ({
      id: operation.id,
      result: result(operation, tuples, values),
    })),
  };
}

/** Execute all requests of a bundle in an isolated Soufflé invocation. */
export function evaluateWithSouffle(bundle: SemanticBundle): RequestResult[] {
  return evaluateBatchWithSouffle([bundle])[0]!;
}

/** Evaluate a batch of bundles in one combined Soufflé invocation with isolated relation prefixes. */
export function evaluateBatchWithSouffle(bundles: SemanticBundle[]): RequestResult[][] {
  if (bundles.length === 0) return [];
  for (const bundle of bundles) validateSemanticBundle(bundle);
  const executable = resolveSouffleExecutable();
  const directory = mkdtempSync(join(tmpdir(), "verdict-souffle-"));
  try {
    const translations: BundleTranslation[] = [];
    const sources: string[] = [];
    for (const [bundleIndex, bundle] of bundles.entries()) {
      const prefix = bundles.length === 1 ? "" : `b${bundleIndex}`;
      const translated = translateBundle(bundle, prefix, true);
      translations.push(translated);
      if (bundle.requests.length > 0) sources.push(translated.source);
    }
    if (sources.length === 0) return bundles.map(() => []);
    const path = join(directory, "program.dl");
    writeFileSync(path, sources.join("\n"));
    execFileSync(executable, ["--no-preprocessor", "-w", "-D", directory, path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return bundles.map((bundle, bundleIndex) => {
      const translated = translations[bundleIndex]!;
      return bundle.requests.map((request, requestIndex) => {
        const relations = translated.requestRelations[requestIndex]!;
        const tuples = new Map<string | typeof authorization, number[][]>();
        for (const [predicate, { name, arity }] of relations) {
          const output = readFileSync(join(directory, name + ".csv"), "utf8");
          tuples.set(predicate, parseCsvOutput(output, arity));
        }
        return decodeRequest(request, tuples, translated.values);
      });
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Evaluate a batch of bundles asynchronously in one combined Soufflé invocation. */
export async function evaluateBatchWithSouffleAsync(
  bundles: SemanticBundle[],
): Promise<RequestResult[][]> {
  if (bundles.length === 0) return [];
  for (const bundle of bundles) validateSemanticBundle(bundle);
  const executable = resolveSouffleExecutable();
  const directory = await mkdtemp(join(tmpdir(), "verdict-souffle-"));
  try {
    const translations: BundleTranslation[] = [];
    const sources: string[] = [];
    for (const [bundleIndex, bundle] of bundles.entries()) {
      const prefix = bundles.length === 1 ? "" : `b${bundleIndex}`;
      const translated = translateBundle(bundle, prefix, true);
      translations.push(translated);
      if (bundle.requests.length > 0) sources.push(translated.source);
    }
    if (sources.length === 0) return bundles.map(() => []);
    const path = join(directory, "program.dl");
    await writeFile(path, sources.join("\n"));
    await execFileAsync(executable, ["--no-preprocessor", "-w", "-D", directory, path], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return await Promise.all(
      bundles.map(async (bundle, bundleIndex) => {
        const translated = translations[bundleIndex]!;
        return Promise.all(
          bundle.requests.map(async (request, requestIndex) => {
            const relations = translated.requestRelations[requestIndex]!;
            const tuples = new Map<string | typeof authorization, number[][]>();
            await Promise.all(
              [...relations.entries()].map(async ([predicate, { name, arity }]) => {
                const output = await readFile(join(directory, name + ".csv"), "utf8");
                tuples.set(predicate, parseCsvOutput(output, arity));
              }),
            );
            return decodeRequest(request, tuples, translated.values);
          }),
        );
      }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function result(
  operation: BundleOperation,
  relations: Map<string | typeof authorization, number[][]>,
  values: Values,
): OperationResult {
  const decode = (id: number) => values.entries[id]!;
  if (operation.kind === "prove") {
    const terms = operation.terms.map((value) => values.id(value));
    return {
      kind: "boolean",
      value: (relations.get(operation.relation ?? operation.predicate) ?? []).some(
        (tuple) => tuple.length === terms.length && tuple.every((id, i) => id === terms[i]),
      ),
    };
  }
  if (operation.kind === "query") {
    const tuples: GroundValue[][] = [];
    for (const tuple of relations.get(operation.relation ?? operation.predicate) ?? []) {
      const free = new Map<string, number>();
      const matches = operation.args.every((arg, i) => {
        const id = tuple[i]!;
        if ("bound" in arg) return values.id(arg.bound) === id;
        if (arg.typeName && arg.typeName !== valueType(decode(id))) return false;
        if (free.has(arg.free)) return free.get(arg.free) === id;
        free.set(arg.free, id);
        return true;
      });
      if (matches) tuples.push([...free.values()].map(decode));
    }
    return { kind: "tuples", tuples: uniqueTuples(tuples) };
  }
  if (operation.kind === "sql.exists" && operation.pairs) {
    const authorized = relations.get(authorization) ?? [];
    return {
      kind: "tuples",
      tuples: uniqueTuples(
        operation.pairs.map(([actor, resource]) => [
          actor,
          resource,
          ...(operation.fragments ?? [{ action: operation.action }]).map((fragment) => {
            const terms = [
              values.id(actor),
              values.id({ kind: "string", value: fragment.action }),
              values.id(resource),
            ];
            const matches = (tuple: number[]) => terms.every((id, i) => tuple[i] === id);
            return { kind: "bool" as const, value: authorized.some(matches) };
          }),
        ]),
      ),
    };
  }
  const actor = values.id(operation.actor);
  const action = values.id({ kind: "string", value: operation.action });
  const allowed = new Set(
    (relations.get(authorization) ?? [])
      .filter((tuple) => tuple[0] === actor && tuple[1] === action)
      .map((tuple) => tuple[2]!),
  );
  const authorized = (resource: GroundValue) => allowed.has(values.id(resource));
  if (operation.kind === "authorize")
    return { kind: "boolean", value: authorized(operation.resource) };
  if (operation.kind === "filter")
    return {
      kind: "values",
      values: operation.candidates.filter(authorized).map(canonicalizeGroundValue),
    };
  const domain =
    operation.kind === "enumerate" ? [...allowed].map(decode) : operation.candidateDomain;
  const matching = domain.filter(
    (value) =>
      authorized(value) &&
      (!("resourceType" in operation) || valueType(value) === operation.resourceType),
  );
  return {
    kind: "values",
    values: uniqueTuples(matching.map((value) => [canonicalizeGroundValue(value)])).map(
      (tuple) => tuple[0]!,
    ),
  };
}

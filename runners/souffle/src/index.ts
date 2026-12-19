import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeGroundValue, uniqueTuples, validateSemanticBundle } from "@useverdict/oracle";
import type {
  BundleOperation,
  GroundValue,
  OperationResult,
  RequestResult,
  SemanticBundle,
} from "@useverdict/oracle";
import { authorization, translate, valueType } from "./translate.js";
import type { Values } from "./translate.js";

/** Execute each request in an isolated Soufflé interpreter invocation. */
export function evaluateWithSouffle(bundle: SemanticBundle): RequestResult[] {
  validateSemanticBundle(bundle);
  const executable =
    process.env.SOUFFLE_BIN ??
    [join(homedir(), ".local/bin/souffle"), "/usr/local/bin/souffle"].find(existsSync) ??
    "souffle";
  const version = execFileSync(executable, ["--version"], { encoding: "utf8" });
  if (!/64bit Domain|Word size: 64 bits/.test(version))
    throw new Error("Soufflé must support 64bit Domain");
  const directory = mkdtempSync(join(tmpdir(), "verdict-souffle-"));
  try {
    return bundle.requests.map((request) => {
      const { source, values, relations } = translate(bundle, request);
      const path = join(directory, "program.dl");
      writeFileSync(path, source);
      execFileSync(executable, ["-D", directory, path], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const tuples = new Map<string | typeof authorization, number[][]>();
      for (const [predicate, { name, arity }] of relations) {
        const output = readFileSync(join(directory, name + ".csv"), "utf8");
        tuples.set(
          predicate,
          output === ""
            ? []
            : arity === 0
              ? [[]]
              : output
                  .trimEnd()
                  .split("\n")
                  .map((line) => line.split("\t").map(Number)),
        );
      }
      return {
        id: request.id,
        operations: request.operations.map((operation) => ({
          id: operation.id,
          result: result(operation, tuples, values),
        })),
      };
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Evaluate a batch in input order, with separate value domains per bundle. */
export function evaluateBatchWithSouffle(bundles: SemanticBundle[]): RequestResult[][] {
  return bundles.map(evaluateWithSouffle);
}

function result(
  operation: BundleOperation,
  relations: Map<string | typeof authorization, number[][]>,
  values: Values,
): OperationResult {
  const decode = (id: number) => values.entries[id]!;
  if (operation.kind === "query") {
    const tuples: GroundValue[][] = [];
    for (const tuple of relations.get(operation.predicate) ?? []) {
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

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  evaluateBundle,
  holdsDataInvariants,
  guardedConformsRequest,
  projectTables,
} from "@useverdict/oracle";
import type {
  SemanticBundle,
  GroundValue,
  BundleOperation,
  BundleRequest,
  RequestResult,
} from "@useverdict/oracle";
import { parseScenarioPolicy } from "./scenario-policy.js";
import { renderPolicyVd } from "./render-vd.js";
import { Prng } from "./prng.js";
import { BundleWorker } from "./worker.js";
import type { WorkerCommand, TargetRequestResult } from "./worker.js";
import { isOptionalSkip } from "./level1.js";
import { shrinkBundle } from "./shrinker.js";

export type InvariantOptions = {
  seeds?: number;
  seedPrefix?: string;
  level?: 1 | 2;
  dialect?: "pg" | "sqlite";
  includeProve?: boolean;
};
const user = (id: string): GroundValue => ({ kind: "identity", entityType: "User", id });
const policy = `
@context declare member(User);
@data_invariant("Every grant has a role") grant_role: assume role(x) if grant(x);
@data_invariant role_access: assume access(x) if role(x);
@data_invariant single: assume y = z if link(x, y) and link(x, z);
@data_invariant fixed: assume x = User:"owner" if owner(x);
@data_invariant separate: assume not (grant(x) and blocked(x));
@data_invariant current: assume x = User:"owner" if member(x);
eligible(x) if grant(x) and role(x) and access(x);
selected(x) if owner(x) and x = User:"owner";
linked(x, y) if link(x, y) and link(x, z) and y = z;
visible(x) if member(x) and owner(x);
allow(x, "read", y) if grant(x) and link(x, y);
deny(x, "read", y) if blocked(x) and link(x, y);
`;

/** Pair each valid session with stale data, keeping the policy and operation order fixed. */
export function generateInvariantCases(options: InvariantOptions = {}): SemanticBundle[] {
  const {
    seeds = 50,
    seedPrefix = "invariant",
    level,
    dialect = "pg",
    includeProve = true,
  } = options;
  if (level !== undefined && level !== 1 && level !== 2) throw Error("Invalid level");
  if (dialect !== "pg" && dialect !== "sqlite") throw Error("Invalid dialect");
  if (!Number.isSafeInteger(seeds) || seeds < 0) throw Error("Invalid seeds");
  const cases: SemanticBundle[] = [];
  for (const l of level ? [level] : [1, 2]) {
    for (let i = 0; i <= seeds; i++) {
      const seed = seedPrefix + "-" + l + "-" + (i || "showcase");
      const rng = new Prng(seed);
      const actor = user(i ? "u" + rng.nextUint32() : "alice"),
        resource = user("doc"),
        owner = user("owner"),
        other = user("other");
      const domain = [resource, owner, other];
      const action = "read";
      const operations: BundleOperation[] = [
        { id: "decision", kind: "authorize", actor, action, resource },
        { id: "list", kind: "enumerate", actor, action, resourceType: "User" },
        { id: "filter", kind: "filter", actor, action, candidates: domain },
        {
          id: "exists",
          kind: "sql.exists",
          actor,
          action,
          correlated: rng.bool(),
          candidateDomain: domain,
        },
        {
          id: "enumerate",
          kind: "sql.enumerate",
          actor,
          action,
          resourceType: "User",
          candidateDomain: domain,
        },
        ...["visible", "eligible", "selected", "linked"].map(
          (predicate): BundleOperation => ({
            id: predicate,
            kind: "query",
            predicate,
            args: predicate === "linked" ? [{ bound: actor }, { free: "y" }] : [{ free: "x" }],
          }),
        ),
      ];
      if (includeProve)
        operations.push(
          { kind: "prove", id: "chain", predicate: "eligible", terms: [actor] },
          { kind: "prove", id: "context", predicate: "visible", terms: [owner] },
          { kind: "prove", id: "constant", predicate: "selected", terms: [owner] },
          { kind: "prove", id: "join", predicate: "linked", terms: [actor, resource] },
          {
            kind: "prove",
            id: "authorization",
            predicate: "authorize",
            terms: [actor, { kind: "string", value: action }, resource],
          },
        );
      const requests: BundleRequest[] = [
        {
          id: "active",
          contextFacts: [{ predicate: "member", terms: [owner] }],
          operations,
          runtimeBindings: {},
        },
        {
          id: "empty",
          contextFacts: [],
          operations: structuredClone(operations),
          runtimeBindings: {},
        },
      ];
      const violations = i
        ? [rng.pick(["tgd", "egd", "constant", "disjoint"])]
        : ["tgd", "egd", "constant", "disjoint"];
      const extras = Array.from({ length: i ? rng.int(1, 4) : 0 }, (_, j) => [
        user("extra" + j),
        resource,
      ]);
      for (const violation of ["valid", ...violations]) {
        const rows: Record<string, GroundValue[][]> = {
          grant: [[actor]],
          role: violation === "tgd" ? [] : [[actor]],
          access: [[actor]],
          blocked: [[violation === "disjoint" ? actor : other]],
          owner: [[owner]],
          link: [[actor, resource]],
        };
        if (violation === "egd") rows.link.push([actor, other]);
        if (violation === "constant") rows.owner.push([other]);
        rows.link.push(...extras);
        const physicalTables = Object.entries(rows).map(([tableName, values]) => {
          const columns = (tableName === "link" ? ["src", "dst"] : ["src"]).map((name) => ({
            name,
            sqlType: "text",
            nullable: false,
          }));
          return {
            tableName,
            columns,
            rows: values.map((tuple) =>
              Object.fromEntries(columns.map((c, j) => [c.name, tuple[j]!])),
            ),
          };
        });
        const declarations = physicalTables.map(
          (t) =>
            "@table(" +
            JSON.stringify(t.tableName) +
            ", " +
            t.columns.map((c) => c.name + ':"text"').join(", ") +
            ") declare " +
            t.tableName +
            "(" +
            t.columns.map(() => "User").join(", ") +
            ");",
        );
        const bundle = parseScenarioPolicy(
          [
            '@database("' + (dialect === "pg" ? "postgres" : "sqlite") + '")',
            ...declarations,
            policy,
          ].join("\n"),
          { seed: seed + "-" + violation, physicalTables, requests },
        );
        if (l === 1) {
          bundle.groundFacts = projectTables(bundle);
          bundle.level = "deductive";
          bundle.capabilities = ["core-deductive", "sql-inline"];
          bundle.declarations.tables = [];
          bundle.physicalTables = [];
        }
        bundle.renderedPolicyVd = renderPolicyVd(bundle);
        cases.push(bundle);
      }
    }
  }
  return cases;
}

type Failure = { reason: string; request?: string; holds?: boolean };
function check(
  bundle: SemanticBundle,
  actual: TargetRequestResult[],
  strict: boolean,
): Failure | undefined {
  if (actual.length !== bundle.requests.length) return { reason: "Request count" };
  for (const [i, request] of bundle.requests.entries()) {
    const response = actual[i]!;
    const failure = { request: request.id, holds: holdsDataInvariants(bundle, request) };
    if (response.id !== request.id || response.operations.length !== request.operations.length)
      return { ...failure, reason: "Response shape" };
    const expected = evaluateBundle({ ...bundle, requests: [request] })[0]!;
    const operations: RequestResult["operations"] = [];
    for (const [j, entry] of response.operations.entries()) {
      const op = request.operations[j]!;
      if (entry.id !== op.id) return { ...failure, reason: "Operation identity" };
      if (entry.result.kind === "unsupported") {
        if (strict || !isOptionalSkip(op, entry.result.reason))
          return { ...failure, reason: "Unsupported " + entry.id };
        operations.push({ id: entry.id, result: expected.operations[j]!.result });
      } else {
        if (op.kind === "prove" && entry.result.kind !== "proof")
          return { ...failure, reason: "Missing proof " + entry.id };
        operations.push({ id: entry.id, result: entry.result });
      }
    }
    if (!guardedConformsRequest(bundle, request, { id: response.id, operations })) {
      const index = operations.findIndex(
        (entry, j) =>
          !guardedConformsRequest(
            bundle,
            { ...request, operations: [request.operations[j]!] },
            { id: response.id, operations: [entry] },
          ),
      );
      return { ...failure, reason: "Invalid result " + (operations[index]?.id ?? "") };
    }
  }
}

/** Compare persistent workers with the guarded oracle and save minimized failures. */
export async function runInvariants(
  options: InvariantOptions & {
    workers: WorkerCommand[];
    strict?: boolean;
    outDir?: string;
    timeoutMs?: number;
  },
) {
  if (!options.workers.length) throw Error("invariants requires --worker");
  const cases = generateInvariantCases(options);
  const failures: { worker: string; seed: string; failure: Failure; path?: string }[] = [];
  let passed = 0;
  for (const command of options.workers) {
    let worker: BundleWorker<TargetRequestResult> | undefined;
    const run = async (bundle: SemanticBundle): Promise<Failure | undefined> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        worker ??= new BundleWorker(command.executable, command.args, command.name, command.cwd);
        const actual = await Promise.race([
          worker.evaluate(bundle),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(Error("Timeout")), options.timeoutMs ?? 10000);
          }),
        ]);
        return check(bundle, actual, !!options.strict);
      } catch (error) {
        await worker?.close();
        worker = undefined;
        return { reason: String(error) };
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      for (const bundle of cases) {
        const failure = await run(bundle);
        if (!failure) {
          passed++;
          continue;
        }
        let path: string | undefined;
        if (options.outDir) {
          const isFailing = async (candidate: SemanticBundle) => {
            if (!candidate.dataInvariants?.length) return false;
            const next = await run(candidate);
            return (
              next?.reason === failure.reason &&
              next.request === failure.request &&
              next.holds === failure.holds
            );
          };
          const shrunk = await shrinkBundle(bundle, { isFailing, verifyFinal: isFailing });
          await mkdir(options.outDir, { recursive: true });
          path = join(options.outDir, "invariant-" + failures.length + ".json");
          await writeFile(
            path,
            JSON.stringify(
              { id: bundle.seed, bundle: shrunk.stats.verified ? shrunk.bundle : bundle },
              null,
              2,
            ) + "\n",
          );
        }
        failures.push({ worker: command.name, seed: bundle.seed, failure, path });
      }
    } finally {
      await worker?.close();
    }
  }
  return { cases: cases.length, passed, failures, fatal: failures.length > 0 };
}

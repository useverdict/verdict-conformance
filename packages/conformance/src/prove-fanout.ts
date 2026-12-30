import { evaluateBundle, verifyProofWitness, projectTables } from "@useverdict/oracle";
import type {
  GroundValue,
  ProveOperation,
  SemanticBundle,
  BundleRequest,
  ProofWitness,
} from "@useverdict/oracle";
import { table, tableDeclarations } from "./fanout.js";
import { parseScenarioPolicy } from "./scenario-policy.js";
import { renderPolicyVd } from "./render-vd.js";
import { sumActualRows } from "./explain.js";
import type { Dialect } from "./shape.js";
import { BundleWorker, evaluateTarget } from "./worker.js";
import type { WorkerCommand, TargetRequestResult } from "./worker.js";

export type ProveFanoutOptions = { dialect?: Dialect; level?: 1 | 2; distractorEdges?: number };
const user = (id: string): GroundValue => ({ kind: "identity", entityType: "User", id });
const goal = (id: string, predicate: string, from: string, to: string): ProveOperation => ({
  kind: "prove",
  id,
  predicate,
  terms: [user(from), user(to)],
});
const layers = 12;
const defaultDistractors = 1024;
const deniedDecision = false;
// Each path needs one origin and one edge and reach fact per hop.
const pathSteps = 2 * (layers + 1) + 1;
const ceilings: Record<string, number> = {
  diamond: pathSteps,
  miss: 0,
  lineage: pathSteps + 2,
  direct: 2,
  denied: 0,
  "cycle-16": 33,
  "cycle-96": 193,
  mutual: pathSteps + 1,
};

/** Build independent graphs so cycle distractors cannot affect diamond plans. */
export function generateProveFanoutBundles({
  dialect = "pg",
  level = 2,
  distractorEdges = defaultDistractors,
}: ProveFanoutOptions = {}): SemanticBundle[] {
  if (dialect !== "pg" && dialect !== "sqlite") throw new Error("Invalid dialect");
  if (level !== 1 && level !== 2) throw new Error("Invalid level");
  if (!Number.isSafeInteger(distractorEdges) || distractorEdges < 0)
    throw new Error("Invalid distractorEdges");
  const edges: string[][] = [];
  let previous = ["start"];
  for (let i = 0; i < layers; i++) {
    const next = [i + "a", i + "b"];
    for (const src of previous) for (const dst of next) edges.push([src, dst]);
    previous = next;
  }
  for (const src of previous) edges.push([src, "end"]);
  return [
    fixture(
      "diamond",
      edges,
      [
        goal("diamond", "reach", "start", "end"),
        goal("miss", "reach", "start", "absent"),
        goal("lineage", "lineage", "start", "doc"),
        goal("direct", "lineage", "start", "direct"),
        {
          kind: "prove",
          id: "denied",
          predicate: "authorize",
          terms: [user("start"), { kind: "string", value: "read" }, user("end")],
        },
      ],
      dialect,
      level,
    ),
    ...[16, 96].map((size) =>
      fixture(
        "cycle-" + size,
        cycle(size, distractorEdges),
        [goal("cycle-" + size, "reach", "c0", "c" + size)],
        dialect,
        level,
      ),
    ),
    fixture("mutual", edges, [goal("mutual", "mirror", "start", "end")], dialect, level),
  ];
}

/** Verify certificates and account for each PostgreSQL plan independently. */
export async function runProveFanout({
  workers,
  dialect = "pg",
  level = 2,
  distractorEdges = defaultDistractors,
  maxActualRows = 5000,
}: ProveFanoutOptions & { workers: WorkerCommand[]; maxActualRows?: number }) {
  if (!Number.isSafeInteger(maxActualRows) || maxActualRows < 0)
    throw new Error("Invalid maxActualRows");
  if (!workers.length) throw new Error("At least one worker is required");
  const bundles = generateProveFanoutBundles({ dialect, level, distractorEdges });
  const issues: string[] = [];
  const steps: Record<string, number> = Object.create(null);
  const actualRows: Record<string, number> = Object.create(null);
  for (const command of workers) {
    const worker = new BundleWorker<TargetRequestResult>(
      command.executable,
      command.args,
      command.name,
      command.cwd,
    );
    try {
      for (const bundle of bundles) {
        const key = command.name + "/" + bundle.seed;
        const response = await evaluateTarget(worker, bundle);
        if (!response.ok) {
          issues.push(key + " " + response.error.message);
          continue;
        }
        const request = bundle.requests[0];
        const output = response.requests[0];
        if (
          response.requests.length !== 1 ||
          output.id !== request.id ||
          output.operations.length !== request.operations.length ||
          output.operations.some((op, i) => op.id !== request.operations[i].id)
        ) {
          issues.push(key + " unexpected response shape");
          continue;
        }
        for (const [i, op] of output.operations.entries()) {
          const id = key + "/" + request.id + "/" + op.id;
          const goal = request.operations[i];
          const result = op.result;
          if (goal.kind !== "prove" || result?.kind !== "proof" || !Array.isArray(result.steps)) {
            issues.push(id + " expected proof");
          } else {
            steps[id] = result.steps.length;
            if (!validProof(bundle, request, goal, result, distractorEdges))
              issues.push(id + " invalid witness");
            if (steps[id] > ceilings[op.id])
              issues.push(id + " steps " + steps[id] + " > " + ceilings[op.id]);
          }
          if (dialect === "pg") {
            try {
              const count = sumActualRows(op.telemetry?.explain);
              actualRows[id] = count;
              if (count > maxActualRows)
                issues.push(id + " actual-rows " + count + " > " + maxActualRows);
            } catch (error) {
              issues.push(id + " " + String(error));
            }
          }
        }
      }
    } finally {
      await worker.close();
    }
  }
  return { dialect, level, maxActualRows, steps, actualRows, issues, fatal: issues.length > 0 };
}

// Authorization includes deny overrides. A positive derivation alone cannot establish it.
function validProof(
  bundle: SemanticBundle,
  request: BundleRequest,
  goal: ProveOperation,
  result: ProofWitness,
  distractorEdges: number,
) {
  if (goal.predicate !== "authorize") return verifyProofWitness(bundle, request, goal, result);
  // The only authorization goal targets the diamond. Its direct share grants
  // access, but reachability denies it regardless of unrelated cycle edges.
  if (distractorEdges > 100) return result.value === deniedDecision && result.steps.length === 0;
  const [actor, action, resource] = goal.terms;
  if (action.kind !== "string") return false;
  const decision = evaluateBundle({
    ...bundle,
    requests: [
      {
        ...request,
        operations: [{ kind: "authorize", id: goal.id, actor, action: action.value, resource }],
      },
    ],
  })[0].operations[0].result;
  return (
    decision.kind === "boolean" &&
    decision.value === deniedDecision &&
    result.value === decision.value &&
    result.steps.length === 0
  );
}

function cycle(size: number, distractorEdges: number) {
  const edges = Array.from({ length: size }, (_, i) => ["c" + i, "c" + (i + 1)]);
  edges.push(["c" + size, "c3"]);
  for (let i = 0; i < distractorEdges; i++) edges.push(["other", "leaf_" + i]);
  return edges;
}

// The direct share competes with a longer route through the diamond's final vertex.
function fixture(
  seed: string,
  edges: string[][],
  operations: ProveOperation[],
  dialect: Dialect,
  level: 1 | 2,
) {
  const physicalTables = [
    table("origin", ["actor"], [[user(edges[0][0])]]),
    table(
      "edge",
      ["src", "dst"],
      edges.map((pair) => pair.map(user)),
    ),
    table(
      "share",
      ["src", "dst"],
      [
        ["end", "doc"],
        ["start", "end"],
        ["start", "direct"],
        ["end", "direct"],
      ].map((pair) => pair.map(user)),
    ),
  ];
  const database = dialect === "pg" ? "postgres" : "sqlite";
  const rules = `reach(x,y) if origin(x) and edge(x,y);
 reach(x,z) if reach(x,y) and edge(y,z);
 lineage(x,z) if share(x,z);
 lineage(x,z) if reach(x,y) and share(y,z);
 allow(x,"read",z) if lineage(x,z);
 deny(x,"read",z) if reach(x,z);`;
  const mutual = seed === "mutual" ? "mirror(x,y) if reach(x,y); reach(x,y) if mirror(x,y);" : "";
  const bundle = parseScenarioPolicy(
    ['@database("' + database + '")', ...tableDeclarations(physicalTables), rules, mutual].join(
      "\n",
    ),
    {
      seed,
      physicalTables,
      requests: [{ id: "request", contextFacts: [], runtimeBindings: {}, operations }],
    },
  );
  if (seed === "diamond")
    bundle.declarations.predicates.push({
      name: "authorize",
      kind: "derived",
      argTypes: ["User", "string", "User"],
    });
  if (level === 1) {
    bundle.groundFacts = projectTables(bundle);
    bundle.level = "deductive";
    bundle.capabilities = ["core-deductive"];
    bundle.physicalTables = [];
    bundle.declarations.tables = [];
    bundle.renderedPolicyVd = '@database("' + database + '")\n' + renderPolicyVd(bundle);
  }
  return bundle;
}

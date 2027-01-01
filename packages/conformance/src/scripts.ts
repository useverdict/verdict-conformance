import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateBundle, scriptSnapshots, verifyProofWitness } from "@useverdict/oracle";
import type {
  ScriptBundle,
  MutableRule,
  ScriptStep,
  ScriptPatternTerm,
  GroundValue,
  SemanticBundle,
  BundleOperation,
} from "@useverdict/oracle";
import { Prng } from "./prng.js";
import { renderGroundValue, renderPolicyVd, renderRule } from "./render-vd.js";
import { ddmin } from "./shrinker.js";
import { BundleWorker, diffRequestResults } from "./worker.js";
import type { WorkerCommand, TargetRequestResult } from "./worker.js";

export function generateScriptBundle(
  seed: string,
  allowPolicySwaps = false,
  allowMutableRules = false,
): ScriptBundle {
  const rng = new Prng(seed);
  const node = (id: string): GroundValue => ({ kind: "identity", entityType: "Node", id });
  const a = node("a"),
    b = node("b"),
    c = node("c");
  const edge = (left: GroundValue, right: GroundValue) => ({
    predicate: "edge",
    terms: [left, right],
  });
  const x = { kind: "var" as const, name: "x", typeName: "Node" };
  const y = { ...x, name: "y" };
  const policy: SemanticBundle = {
    version: 1,
    seed,
    level: "deductive",
    capabilities: ["core-deductive"],
    declarations: {
      entities: ["Node"],
      globals: [{ name: "actor", typeName: "Node" }],
      tables: [],
      predicates: [
        { name: "edge", kind: "fact", argTypes: ["Node", "Node"], acceptContext: true },
        { name: "seen", kind: "derived", argTypes: ["Node"] },
      ],
    },
    rules: {
      helpers: [
        {
          id: "seen_rule",
          head: { predicate: "seen", terms: [y] },
          body: {
            kind: "atom",
            predicate: "edge",
            terms: [{ kind: "global", name: "actor", typeName: "Node" }, y],
          },
        },
      ],
      allows: [
        {
          id: "grant",
          head: {
            predicate: "allow",
            terms: [x, { kind: "const", value: { kind: "string", value: "read" } }, y],
          },
          body: { kind: "atom", predicate: "edge", terms: [x, y] },
        },
      ],
      denies: [],
    },
    groundFacts: [edge(a, b)],
    physicalTables: [],
    requests: [],
    renderedPolicyVd: "",
  };

  const evaluate = (id: string): Extract<ScriptStep, { kind: "evaluate" }> => ({
    kind: "evaluate",
    id,
    operations: [
      { id: "check", kind: "authorize", actor: a, action: "read", resource: b },
      { id: "list", kind: "enumerate", actor: a, action: "read", resourceType: "Node" },
      { id: "select", kind: "filter", actor: a, action: "read", candidates: [a, b, c] },
      { id: "lookup", kind: "query", predicate: "seen", args: [{ free: "v" }] },
      { id: "proof", kind: "prove", predicate: "seen", terms: [rng.pick([b, c])] },
    ],
  });
  const exact = (value: GroundValue): ScriptPatternTerm => ({ kind: "exact", value });
  const extra = rng
    .shuffle([a, b, c])
    .slice(0, rng.int(0, 3))
    .map((value) => ({ ...edge(value, a), tags: rng.pick([[], ["extra"], ["sync:2"]]) }));
  const tag = rng.pick(["imported", "sync:1"]);
  const mutableRules: MutableRule[] = [];
  if (allowMutableRules) {
    policy.declarations.predicates.push({
      name: "temporary_edge",
      kind: "derived",
      argTypes: ["Node", "Node"],
    });
    mutableRules.push({
      tags: ["temporary"],
      rule: {
        id: "temporary_rule",
        head: { predicate: "temporary_edge", terms: [x, y] },
        body: { kind: "atom", predicate: "edge", terms: [x, y] },
      },
    });
  }
  const steps: ScriptStep[] = [
    { kind: "setPolicy", policy, ...(allowMutableRules ? { mutableRules } : {}) },
    { kind: "letGlobal", name: "actor", value: a },
    {
      kind: "mutate",
      deletes: [],
      inserts: [
        { ...edge(a, b), tags: [tag] },
        { ...edge(b, b), tags: [] },
        { ...edge(a, c), tags: [tag, "extra"] },
        { ...edge(c, b), tags: [tag] },
        ...extra,
      ],
    },
    evaluate("before"),
    {
      kind: "mutate",
      deletes: [
        { predicate: "edge", terms: [exact(a), exact(b)], tags: [] },
        {
          predicate: "edge",
          terms: [
            { kind: "named", name: "x", typeName: "Node" },
            { kind: "named", name: "x" },
          ],
          tags: [],
        },
        {
          predicate: "edge",
          terms: [{ kind: "qualified", typeName: "Node" }, { kind: "wildcard" }],
          tags: [tag],
        },
      ],
      inserts: [
        { ...edge(b, b), tags: [tag] },
        { ...edge(b, b), tags: [tag] },
      ],
    },
    { ...evaluate("temporary"), contextFacts: [edge(b, c)], runtimeBindings: { actor: b } },
    evaluate("after"),
    {
      kind: "mutate",
      deletes: [{ terms: [], tags: [tag] }],
      inserts: [{ ...edge(c, c), tags: [] }],
    },
    { kind: "letGlobal", name: "actor", value: rng.pick([b, c]) },
  ];
  if (allowMutableRules) {
    const check = (id: string): ScriptStep => ({
      kind: "evaluate",
      id,
      operations: [
        {
          id: "mutable",
          kind: "query",
          predicate: "temporary_edge",
          args: [{ bound: a }, { bound: b }],
        },
      ],
    });
    steps.push(
      check("before_rule_delete"),
      { kind: "mutate", deletes: [{ terms: [], tags: ["temporary"] }], inserts: [] },
      check("after_rule_delete"),
    );
  }
  if (allowPolicySwaps)
    steps.push({
      kind: "setPolicy",
      policy: { ...policy, groundFacts: [edge(c, a)], rules: { ...policy.rules, allows: [] } },
    });
  steps.push(evaluate("final"));
  return renderScriptBundle({ version: 1, seed, steps });
}

function renderScriptBundle(bundle: ScriptBundle): ScriptBundle {
  const steps = bundle.steps.map((step) =>
    step.kind === "setPolicy"
      ? { ...step, policy: { ...step.policy, renderedPolicyVd: renderPolicyVd(step.policy, true) } }
      : step,
  );
  if (steps.filter((s) => s.kind === "setPolicy").length !== 1)
    return { ...bundle, steps, renderedScriptVd: undefined };
  const tuple = (p: string, terms: string[]) => p + "(" + terms.join(", ") + ")";
  const fact = (f: { predicate: string; terms: GroundValue[] }) =>
    tuple(f.predicate, f.terms.map(renderGroundValue));
  const tags = (values: string[]) => values.map((t) => " #" + t).join("");
  const pattern = (term: ScriptPatternTerm) =>
    term.kind === "exact"
      ? renderGroundValue(term.value)
      : term.kind === "wildcard"
        ? "_"
        : (term.kind === "named" ? term.name : "_") + (term.typeName ? ": " + term.typeName : "");
  const op = (o: BundleOperation) => {
    switch (o.kind) {
      case "query":
        return tuple(
          o.predicate,
          o.args.map((arg) => ("bound" in arg ? renderGroundValue(arg.bound) : "?" + arg.free)),
        );
      case "prove":
        return fact(o);
      case "authorize":
      case "filter":
      case "enumerate":
        return tuple("authorize", [
          renderGroundValue(o.actor),
          JSON.stringify(o.action),
          o.kind === "authorize" ? renderGroundValue(o.resource) : "?resource",
        ]);
      default:
        throw Error("Unsupported script operation");
    }
  };
  const lines = steps.flatMap((step) => {
    switch (step.kind) {
      case "setPolicy":
        return [
          step.policy.renderedPolicyVd,
          ...(step.mutableRules ?? []).map(({ rule, tags }) =>
            tags.length
              ? `@tag(${tags.map((tag) => "#" + tag).join(", ")}) {\n${renderRule(rule)}\n}`
              : renderRule(rule),
          ),
        ];
      case "letGlobal":
        return ["let $" + step.name + " = " + renderGroundValue(step.value) + ";"];
      case "mutate":
        return [
          "commit {",
          ...step.deletes.map(
            (d) =>
              "delete" +
              (d.predicate ? " " + tuple(d.predicate, d.terms.map(pattern)) : "") +
              tags(d.tags) +
              ";",
          ),
          ...step.inserts.map((i) => fact(i) + tags(i.tags) + ";"),
          "}",
        ];
      case "evaluate":
        return [
          step.id + ": query {",
          ...Object.entries(step.runtimeBindings ?? {}).map(
            ([n, v]) => "let $" + n + " = " + renderGroundValue(v) + ";",
          ),
          ...(step.contextFacts ?? []).map((f) => fact(f) + ";"),
          ...step.operations.map((o) => o.id + ": " + op(o) + "?;"),
          "}",
        ];
    }
  });
  return { ...bundle, steps, renderedScriptVd: lines.join("\n") + "\n" };
}

export async function shrinkScriptBundle(
  bundle: ScriptBundle,
  fails: (candidate: ScriptBundle) => Promise<boolean>,
) {
  let current = bundle;
  const test = async (steps: ScriptStep[]) => {
    const candidate = renderScriptBundle({ ...bundle, steps });
    try {
      scriptSnapshots(candidate);
    } catch {
      return false;
    }
    if (!(await fails(candidate))) return false;
    current = candidate;
    return true;
  };
  await ddmin(bundle.steps, 1, test);
  for (const [index, step] of current.steps.entries()) {
    const replace = (next: ScriptStep) =>
      test(current.steps.map((s, i) => (i === index ? next : s)));
    if (step.kind === "evaluate")
      await ddmin(step.operations, 0, (operations) => replace({ ...step, operations }));
    if (step.kind === "mutate") {
      const deletes = await ddmin(step.deletes, 0, (deletes) => replace({ ...step, deletes }));
      await ddmin(step.inserts, 0, (inserts) => replace({ ...step, deletes, inserts }));
    }
    if (step.kind === "setPolicy") {
      const mutableRules = await ddmin(step.mutableRules ?? [], 0, (mutableRules) =>
        replace({ ...step, mutableRules }),
      );
      const groundFacts = await ddmin(step.policy.groundFacts, 0, (groundFacts) =>
        replace({ ...step, mutableRules, policy: { ...step.policy, groundFacts } }),
      );
      const rules = { ...step.policy.rules };
      for (const group of ["helpers", "allows", "denies"] as const) {
        rules[group] = await ddmin(rules[group], 0, (items) =>
          replace({
            ...step,
            mutableRules,
            policy: { ...step.policy, groundFacts, rules: { ...rules, [group]: items } },
          }),
        );
      }
    }
  }
  return current;
}

export function compareScriptResults(bundle: ScriptBundle, actual: TargetRequestResult[]) {
  const snapshots = scriptSnapshots(bundle);
  const expected = snapshots.flatMap((snapshot) => evaluateBundle(snapshot));
  actual = structuredClone(actual);
  for (const [i, row] of actual.entries())
    for (const [j, op] of row.operations.entries()) {
      const snapshot = snapshots[i];
      const request = snapshot?.requests[0];
      const goal = request?.operations[j];
      if (goal?.kind === "prove" && op.result.kind !== "proof")
        return "Missing witness for " + op.id;
      if (goal?.kind === "prove" && op.result.kind === "proof") {
        if (!verifyProofWitness(snapshot!, request!, goal, op.result))
          return "Invalid witness for " + op.id;
        op.result = { kind: "boolean", value: op.result.value };
      }
    }
  return diffRequestResults("oracle", expected, "worker", actual);
}

export async function runScripts(options: {
  workers: WorkerCommand[];
  seeds?: number;
  seedPrefix?: string;
  allowPolicySwaps?: boolean;
  allowMutableRules?: boolean;
  outDir?: string;
}) {
  if (!options.workers.length) throw Error("At least one worker is required");
  const issues: string[] = [];
  const out = options.outDir ?? "reproducers";
  const workers = options.workers.map((c) => ({
    name: c.name,
    worker: new BundleWorker<TargetRequestResult>(c.executable, c.args, c.name, c.cwd),
  }));
  let completed = 0;
  try {
    for (let i = 0; i < (options.seeds ?? 200); i++) {
      const bundle = generateScriptBundle(
        (options.seedPrefix ?? "scripts") + i,
        options.allowPolicySwaps,
        options.allowMutableRules,
      );
      for (const { worker, name } of workers) {
        const compare = async (b: ScriptBundle) => {
          try {
            return compareScriptResults(b, await worker.evaluateScript(b));
          } catch (error) {
            return String(error);
          }
        };
        const issue = await compare(bundle);
        if (!issue) continue;
        const scriptBundle = await shrinkScriptBundle(
          bundle,
          async (b) => (await compare(b)) === issue,
        );
        mkdirSync(out, { recursive: true });
        const path = join(out, "script-" + i + "-" + name + ".json");
        writeFileSync(path, JSON.stringify({ id: "repro", scriptBundle }, null, 2));
        issues.push(name + " " + issue + " " + path);
      }
      completed++;
    }
  } finally {
    await Promise.all(workers.map((w) => w.worker.close()));
  }
  return { completed, issues, fatal: issues.length > 0 };
}

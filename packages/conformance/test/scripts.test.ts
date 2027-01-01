import { expect, test } from "vitest";
import { evaluateScript } from "@useverdict/oracle";
import {
  generateScriptBundle,
  shrinkScriptBundle,
  compareScriptResults,
  frontendCases,
  runFrontend,
} from "../src/index.js";

test("shrinking retains a failing operation and regenerates a matching script", async () => {
  const bundle = generateScriptBundle("shrink");
  const reduced = await shrinkScriptBundle(bundle, async (b) =>
    evaluateScript(b).some((r) => r.operations.some((o) => o.id === "lookup")),
  );
  expect(reduced.steps.filter((s) => s.kind === "evaluate")).toHaveLength(1);
  expect(reduced.renderedScriptVd).toContain("lookup:");
  expect(reduced.renderedScriptVd).not.toContain("proof:");
});
test("a fabricated positive proof fails even with the correct decision", () => {
  const bundle = generateScriptBundle("witness");
  const results = evaluateScript(bundle);
  const proof = results[0]!.operations.find((op) => op.id === "proof")!;
  proof.result = { kind: "proof", value: true, steps: [] };
  expect(compareScriptResults(bundle, results)).toContain("Invalid witness");
});
test("syntax workers see only flagged inputs and acceptance mismatches fail", async () => {
  const cases = frontendCases(0);
  const worker = {
    name: "parser",
    executable: process.execPath,
    args: [
      "-e",
      `require("node:readline").createInterface({input:process.stdin}).on("line",line=>console.log(JSON.stringify({id:JSON.parse(line).id,ok:true,accepted:false})))`,
    ],
  };
  const result = await runFrontend({
    workers: [],
    syntaxOnlyWorkers: [worker],
    seeds: 0,
    oracle: {
      checkFrontend: (request) =>
        cases.find(
          (c) =>
            c.policyVd === request.policyVd &&
            c.hostMode === request.hostMode &&
            c.profile === request.profile &&
            c.ignoreDatabaseDirectives === request.ignoreDatabaseDirectives,
        )?.accepted
          ? { accepted: true, describe: {} }
          : { accepted: false, errorMessage: "invalid" },
      close() {},
    },
  });
  expect(result.issues).toHaveLength(cases.filter((c) => c.syntaxOnlyCheck && c.accepted).length);
});

test("a witness must replay against the snapshot that supplied its premises", () => {
  const bundle = generateScriptBundle("proof");
  const first = bundle.steps.find((s) => s.kind === "evaluate");
  if (first?.kind !== "evaluate") throw Error("Missing evaluation");
  const goal = first.operations.find((o) => o.kind === "prove")!;
  if (goal.kind !== "prove") throw Error("Missing goal");
  const policy = bundle.steps[0]!;
  if (policy.kind !== "setPolicy") throw Error("Missing policy");
  const edge = policy.policy.groundFacts[0]!;
  goal.terms = [edge.terms[1]!];
  bundle.steps = bundle.steps.slice(0, bundle.steps.indexOf(first) + 1);
  const results = evaluateScript(bundle);
  expect(compareScriptResults(bundle, results)).toContain("Missing witness");
  results[0]!.operations.find((o) => o.id === goal.id)!.result = {
    kind: "proof",
    value: true,
    steps: [edge, { predicate: "seen", terms: goal.terms }],
  };
  expect(compareScriptResults(bundle, results)).toBeNull();
});

test("script and policy sources reflect the effective profile, swaps and shrinking", async () => {
  const single = generateScriptBundle("profile");
  expect(single.renderedScriptVd).toMatch(/^@profile\("authorization"\)/);
  const source = single.renderedScriptVd!;
  expect(source.match(/@profile/g)).toHaveLength(1);
  expect(source.match(/@tag\(#_program\)/g)).toHaveLength(1);
  const block = source.match(/@tag\(#_program\) \{\n([\s\S]*?)\n\}\nlet /)?.[1];
  expect(block).toContain("declare $actor: Node;");
  expect(block).toContain("declare edge(");
  expect(block).toContain("allow(");
  expect(block).toContain('edge(Node:"a", Node:"b");');
  const swapped = generateScriptBundle("profile", true);
  const policies = swapped.steps.filter((s) => s.kind === "setPolicy");
  expect(policies[1]!.policy.renderedPolicyVd).not.toContain("allow(");
  const reduced = await shrinkScriptBundle(single, async (b) =>
    b.steps.some((s) => s.kind === "evaluate"),
  );
  const policy = reduced.steps.find((s) => s.kind === "setPolicy")!.policy;
  expect(policy.renderedPolicyVd).not.toContain("allow(");
  expect(policy.renderedPolicyVd).not.toContain("edge(Node:");
  expect(policy.groundFacts).toEqual([]);
});
test("only curated cases reach syntax workers", () => {
  expect(
    frontendCases(200)
      .slice(frontendCases(0).length)
      .every((c) => c.syntaxOnlyCheck === false),
  ).toBe(true);
});

test.each(["_program", "_sys", ""])(
  "commit inserts and delete filters reject reserved tag %s",
  (tag) => {
    const bundle = generateScriptBundle("reserved");
    const policy = bundle.steps[0]!;
    if (policy.kind !== "setPolicy") throw Error("Missing policy");
    const fact = policy.policy.groundFacts[0]!;
    const mutation = { kind: "mutate" as const, inserts: [], deletes: [] };
    expect(() =>
      evaluateScript({
        ...bundle,
        steps: [policy, { ...mutation, inserts: [{ ...fact, tags: [tag] }] }],
      }),
    ).toThrow("Invalid tag");
    expect(() =>
      evaluateScript({
        ...bundle,
        steps: [policy, { ...mutation, deletes: [{ terms: [], tags: [tag] }] }],
      }),
    ).toThrow("Invalid tag");
  },
);

test("tag-only deletion retracts a mutable rule after its first evaluation", () => {
  const bundle = generateScriptBundle("mutable", false, true);
  expect(bundle.renderedScriptVd).toContain("@tag(#temporary)");
  expect(bundle.renderedScriptVd).toContain("delete #temporary;");
  const values = evaluateScript(bundle).flatMap((r) =>
    r.operations.filter((o) => o.id === "mutable").map((o) => o.result),
  );
  expect(values).toEqual([
    { kind: "tuples", tuples: [[]] },
    { kind: "tuples", tuples: [] },
  ]);
});
test("delete accepts at most one tag for both patterns and tag-only statements", () => {
  const bundle = generateScriptBundle("tags");
  const policy = bundle.steps[0]!;
  for (const pattern of [
    { terms: [] },
    { predicate: "edge", terms: [{ kind: "wildcard" as const }, { kind: "wildcard" as const }] },
  ]) {
    expect(() =>
      evaluateScript({
        ...bundle,
        steps: [
          policy,
          { kind: "mutate", inserts: [], deletes: [{ ...pattern, tags: ["a", "b"] }] },
        ],
      }),
    ).toThrow("tag");
  }
});

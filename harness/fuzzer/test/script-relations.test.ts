import { test, expect } from "vitest";
import { evaluateScript } from "@useverdict/oracle";
import type { ScriptBundle, SemanticBundle } from "@useverdict/oracle";
import { generateScriptBundle } from "@useverdict/conformance";
import { LeanSpecWorker, resolveLeanSpecBinary } from "../src/coordinator.js";

test("identical tuples in specialized relations have independent owners", async () => {
  const terms = [{ kind: "int", value: "1" }] as const;
  const fact = { predicate: "edge", relation: "edge_node", terms: [...terms] };
  const policy: SemanticBundle = {
    version: 1,
    seed: "relations",
    level: "deductive",
    capabilities: ["core-deductive"],
    declarations: {
      entities: [],
      globals: [],
      tables: [],
      predicates: ["edge_node", "edge_other"].map((name) => ({
        name,
        sourceName: "edge",
        kind: "fact",
        argTypes: ["int"],
      })),
    },
    rules: { allows: [], denies: [], helpers: [] },
    physicalTables: [],
    requests: [],
    groundFacts: [fact, { ...fact, relation: "edge_other" }],
    renderedPolicyVd: "",
  };
  const bundle: ScriptBundle = {
    version: 1,
    seed: "relations",
    steps: [
      { kind: "setPolicy", policy },
      {
        kind: "evaluate",
        id: "initial",
        operations: ["edge_node", "edge_other"].map((relation) => ({
          id: relation,
          kind: "query",
          predicate: "edge",
          relation,
          args: [{ free: "x" }],
        })),
      },
      {
        kind: "mutate",
        deletes: [],
        inserts: [
          { predicate: "edge_node", terms: fact.terms, tags: ["keep"] },
          { predicate: "edge_other", terms: fact.terms, tags: ["drop"] },
        ],
      },
      { kind: "setPolicy", policy: { ...policy, groundFacts: [] } },
      {
        kind: "mutate",
        deletes: [{ predicate: "edge_other", terms: [{ kind: "wildcard" }], tags: [] }],
        inserts: [],
      },
      {
        kind: "evaluate",
        id: "q",
        operations: ["edge_node", "edge_other"].map((relation) => ({
          id: relation,
          kind: "query",
          predicate: "edge",
          relation,
          args: [{ free: "x" }],
        })),
      },
    ],
  };
  const lean = new LeanSpecWorker(resolveLeanSpecBinary());
  try {
    const results = await lean.evaluateScript(bundle);
    expect(results[1]!.operations.map((o) => o.result)).toEqual([
      { kind: "tuples", tuples: [terms] },
      { kind: "tuples", tuples: [] },
    ]);
    expect(evaluateScript(bundle)).toEqual(results);
  } finally {
    await lean.close();
  }
});

test("mutable rule owners survive compatible policy swaps and pattern deletes", async () => {
  const bundle = generateScriptBundle("rule-swap", false, true);
  const initial = bundle.steps[0]!;
  if (initial.kind !== "setPolicy") throw Error("Missing policy");
  const rule = initial.mutableRules![0]!.rule;
  const check = bundle.steps.find((s) => s.kind === "evaluate" && s.id === "before_rule_delete")!;
  const steps: ScriptBundle["steps"] = [
    { ...initial, mutableRules: [{ rule, tags: ["a", "b"] }] },
    { kind: "setPolicy", policy: initial.policy },
    {
      kind: "mutate",
      deletes: [
        { predicate: "edge", terms: [{ kind: "wildcard" }, { kind: "wildcard" }], tags: ["a"] },
      ],
      inserts: [],
    },
    check,
    { kind: "mutate", deletes: [{ terms: [], tags: ["a"] }], inserts: [] },
    check,
    { kind: "mutate", deletes: [{ terms: [], tags: ["b"] }], inserts: [] },
    check,
  ];
  const script = { ...bundle, steps, renderedScriptVd: undefined };
  const lean = new LeanSpecWorker(resolveLeanSpecBinary());
  try {
    const results = await lean.evaluateScript(script);
    expect(results.map((r) => r.operations[0]!.result)).toEqual([
      { kind: "tuples", tuples: [[]] },
      { kind: "tuples", tuples: [[]] },
      { kind: "tuples", tuples: [] },
    ]);
    expect(evaluateScript(script)).toEqual(results);
    for (const tags of [["_program"], ["_sys"], [""]]) {
      const invalid = { ...script, steps: [{ ...initial, mutableRules: [{ rule, tags }] }] };
      expect(() => evaluateScript(invalid)).toThrow("Invalid tag");
      await expect(lean.evaluateScript(invalid)).rejects.toThrow("Reserved tag");
    }
    const incompatible = {
      ...script,
      steps: [
        steps[0]!,
        {
          kind: "setPolicy" as const,
          policy: {
            ...initial.policy,
            declarations: {
              ...initial.policy.declarations,
              predicates: initial.policy.declarations.predicates.filter(
                (p) => p.name !== "temporary_edge",
              ),
            },
          },
        },
      ],
    };
    expect(() => evaluateScript(incompatible)).toThrow();
    await expect(lean.evaluateScript(incompatible)).rejects.toThrow();
  } finally {
    await lean.close();
  }
});

test.each(["policy", "program"])(
  "user tag %s is removable while program assertions survive",
  async (tag) => {
    const bundle = generateScriptBundle("user-tag", false, true);
    const initial = bundle.steps[0]!;
    if (initial.kind !== "setPolicy") throw Error("Missing program");
    const fact = initial.policy.groundFacts[0]!;
    const extra = { ...fact, terms: [fact.terms[1]!, fact.terms[0]!] };
    const query: ScriptBundle["steps"][number] = {
      kind: "evaluate",
      id: "query",
      operations: [
        { kind: "query", id: "facts", predicate: "edge", args: [{ free: "x" }, { free: "y" }] },
        {
          kind: "query",
          id: "rule",
          predicate: "temporary_edge",
          args: [{ free: "x" }, { free: "y" }],
        },
        {
          kind: "authorize",
          id: "grant",
          actor: fact.terms[0]!,
          action: "read",
          resource: fact.terms[1]!,
        },
      ],
    };
    const script: ScriptBundle = {
      version: 1,
      seed: tag,
      steps: [
        { ...initial, mutableRules: [{ rule: initial.mutableRules![0]!.rule, tags: [tag] }] },
        {
          kind: "mutate",
          deletes: [],
          inserts: [
            { ...extra, tags: [tag] },
            { ...fact, tags: [tag] },
          ],
        },
        query,
        { kind: "mutate", deletes: [{ terms: [], tags: [tag] }], inserts: [] },
        query,
      ],
    };
    const lean = new LeanSpecWorker(resolveLeanSpecBinary());
    try {
      const results = await lean.evaluateScript(script);
      expect(evaluateScript(script)).toEqual(results);
      expect(results[0]!.operations[0]!.result).toEqual({
        kind: "tuples",
        tuples: [fact.terms, extra.terms],
      });
      expect(results[1]!.operations.map((o) => o.result)).toEqual([
        { kind: "tuples", tuples: [fact.terms] },
        { kind: "tuples", tuples: [] },
        { kind: "boolean", value: true },
      ]);
    } finally {
      await lean.close();
    }
  },
);

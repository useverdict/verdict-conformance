import { expect, test } from "vitest";
import { evaluateBundle } from "@useverdict/oracle";
import { campaignBundle, campaignLevel2Bundle, compareCampaignResults } from "../src/index.js";
import type { TargetRequestResult } from "../src/index.js";

test.each(["level1", "pg", "sqlite"] as const)(
  "%s appends proof goals and checks certificates",
  (dialect) => {
    const generate = (includeProve: boolean) =>
      dialect === "level1"
        ? campaignBundle("proof-1", false, false, includeProve)
        : campaignLevel2Bundle("proof-1", dialect, false, includeProve);
    const bundle = generate(true);
    const legacy = generate(false);
    const expected = evaluateBundle(bundle);
    const actual: TargetRequestResult[] = structuredClone(expected);
    for (const [i, request] of bundle.requests.entries()) {
      expect(request.operations.filter((o) => o.kind !== "prove")).toEqual(
        legacy.requests[i].operations,
      );
      const proofs = actual[i].operations.filter((_, j) => request.operations[j].kind === "prove");
      expect(proofs.map((o) => o.result)).toEqual(
        expect.arrayContaining([
          { kind: "boolean", value: true },
          { kind: "boolean", value: false },
        ]),
      );
      for (const proof of proofs)
        proof.result = { kind: "unsupported", reason: "prove-unsupported" };
    }
    expect(compareCampaignResults(bundle, expected, "worker", actual)).toBeNull();
    const index = bundle.requests[0].operations.findIndex(
      (op, i) =>
        op.kind === "prove" &&
        expected[0].operations[i].result.kind === "boolean" &&
        expected[0].operations[i].result.value,
    );
    actual[0].operations[index].result = { kind: "proof", value: true, steps: [] };
    expect(compareCampaignResults(bundle, expected, "worker", actual)).toBeTruthy();
  },
);

test("cyclic reachability requires grounded premises and accepts a valid witness", () => {
  const bundle = campaignBundle("seed1", false, false, true);
  const request = bundle.requests[0];
  const goal = request.operations.find((op) => op.kind === "prove" && op.predicate === "reach");
  if (goal?.kind !== "prove") throw new Error("missing cyclic proof");
  const actor = goal.terms[0];
  const forward = bundle.groundFacts.find(
    (f) => f.predicate === "edge" && JSON.stringify(f.terms[0]) === JSON.stringify(actor),
  )!;
  const reverse = { predicate: "edge", terms: [forward.terms[1], actor] };
  const input = { ...bundle, requests: [{ ...request, operations: [goal] }] };
  const expected = evaluateBundle(input);
  const steps = [
    forward,
    reverse,
    { predicate: "reach", terms: forward.terms },
    { predicate: "reach", terms: goal.terms },
  ];
  const actual: TargetRequestResult[] = [
    {
      id: request.id,
      operations: [{ id: goal.id, result: { kind: "proof", value: true, steps } }],
    },
  ];
  expect(compareCampaignResults(input, expected, "worker", actual)).toBeNull();
  steps.splice(1, 1);
  expect(compareCampaignResults(input, expected, "worker", actual)).toBeTruthy();
});

test("proof sampling follows shared grant premises and selects a real deny override", () => {
  const bundle = campaignBundle("seed7", false, false, true);
  const request = bundle.requests[0];
  const proofs = request.operations.filter((op) => op.kind === "prove");
  const [grant, parent, inherited] = proofs;
  expect([grant.predicate, parent.predicate, inherited.predicate]).toEqual([
    "has_role",
    "has_ancestor",
    "has_role",
  ]);
  expect(grant.terms[2]).toEqual(parent.terms[1]);
  expect(inherited.terms).toEqual([grant.terms[0], grant.terms[1], parent.terms[0]]);
  const blocked = proofs.find((op) => op.predicate === "blocked")!;
  const check = {
    kind: "authorize" as const,
    id: "check",
    actor: blocked.terms[0],
    action: "read",
    resource: blocked.terms[1],
  };
  const input = { ...bundle, requests: [{ ...request, operations: [check, blocked] }] };
  const decisions = evaluateBundle(input)[0].operations;
  expect(decisions.map((o) => o.result)).toEqual([
    { kind: "boolean", value: false },
    { kind: "boolean", value: true },
  ]);
  const allowed = evaluateBundle({ ...input, rules: { ...bundle.rules, denies: [] } })[0]
    .operations;
  expect(allowed[0].result).toEqual({ kind: "boolean", value: true });
});

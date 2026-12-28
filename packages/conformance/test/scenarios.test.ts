import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { dependencies } from "../src/dependencies.js";
import { evaluateBundle } from "@useverdict/oracle";
import { parseScenarioPolicy, scenarios } from "../src/scenarios.js";

test("both dialects load verbatim policies and preserve the source assertions", () => {
  for (const dialect of ["pg", "sqlite"] as const) {
    const bundles = scenarios(dialect);
    expect(bundles).toHaveLength(19);
    for (const bundle of bundles) {
      const dir = new URL("../scenarios/" + bundle.seed + "/", import.meta.url);
      expect(bundle.renderedPolicyVd).toBe(
        readFileSync(new URL(dialect === "pg" ? "policy.vd" : "policy.sqlite.vd", dir), "utf8"),
      );
      const fixture = JSON.parse(readFileSync(new URL("scenario.json", dir), "utf8"));
      const results = evaluateBundle(bundle);
      for (const [id, expected] of Object.entries(fixture.assertions)) {
        const result = results.flatMap((r) => r.operations).find((op) => op.id === id)?.result;
        expect(
          result?.kind === "boolean"
            ? result.value
            : result?.kind === "tuples" && result.tuples.length > 0,
          bundle.seed + "/" + id,
        ).toBe(expected);
      }
    }
  }
});
test("the parser resolves static facts, constants, typed terms and inferred arguments", () => {
  const text = `@profile("general") @database("postgres")
 // Leading comments and quoted IDs
 const $limit = 4;
 points(User:"alice", 5);
 eligible(u) if points(u, n) and n > $limit;`;
  const bundle = parseScenarioPolicy(text, {
    seed: "example",
    physicalTables: [],
    requests: [
      {
        id: "r",
        contextFacts: [],
        runtimeBindings: {},
        operations: [{ id: "q", kind: "query", predicate: "eligible", args: [{ free: "u" }] }],
      },
    ],
  });
  expect(evaluateBundle(bundle)[0].operations[0].result).toEqual({
    kind: "tuples",
    tuples: [[{ kind: "identity", entityType: "User", id: "alice" }]],
  });
  expect(bundle.renderedPolicyVd).toBe(text);
});

test("the policy controls mapped storage and rejects incompatible fixtures", () => {
  const text = '@database("postgres") @table("items", id: "uuid") declare item(Item);';
  expect(() =>
    parseScenarioPolicy(text, {
      seed: "mismatch",
      requests: [],
      physicalTables: [
        {
          tableName: "items",
          columns: [{ name: "id", sqlType: "text", nullable: false }],
          rows: [],
        },
      ],
    }),
  ).toThrow("Physical type mismatch");
});

test("enumeration alone excludes all items for a suspended user", () => {
  const fixture = scenarios("pg").find((b) => b.seed === "item-role-lineage")!;
  const request = fixture.requests[0]!;
  const op = request.operations.find((o) => o.kind === "enumerate")!;
  if (op.kind !== "enumerate" || op.actor.kind !== "identity") throw Error("Expected user");
  request.operations = [op];
  fixture.requests = [request];
  const bundle = parseScenarioPolicy(fixture.renderedPolicyVd!, fixture);
  const enumerate = () => evaluateBundle(bundle)[0]!.operations[0]!.result;
  expect(enumerate()).toMatchObject({ values: expect.arrayContaining([expect.anything()]) });
  bundle.physicalTables
    .find((t) => t.tableName === "suspended_users")!
    .rows.push({
      user_id: { kind: "string", value: op.actor.id },
    });
  expect(enumerate()).toEqual({ kind: "values", values: [] });
});

test("context facts and proof goals use their typed relations without changing source names", () => {
  const alice = { kind: "identity" as const, entityType: "User", id: "alice" };
  const team = { kind: "identity" as const, entityType: "Team", id: "dev" };
  const bundle = parseScenarioPolicy(
    `@profile("general") @database("postgres")
    @context declare member(User);
    member(User:bob);
    member(Team:dev);`,
    {
      seed: "overloads",
      physicalTables: [],
      requests: [
        {
          id: "r",
          runtimeBindings: {},
          contextFacts: [{ predicate: "member", terms: [alice] }],
          operations: [alice, team].map((value, i) => ({
            kind: "prove",
            id: String(i),
            predicate: "member",
            terms: [value],
          })),
        },
      ],
    },
  );
  expect(bundle.requests[0]!.contextFacts[0]!.predicate).toBe("member");
  expect(evaluateBundle(bundle)[0]!.operations.map((op) => op.result)).toEqual([
    { kind: "boolean", value: true },
    { kind: "boolean", value: true },
  ]);
});

test("folder writes only require the admin lookup", () => {
  const bundle = scenarios("pg").find((b) => b.seed === "permission-delegation")!;
  const op = bundle.requests.flatMap((r) => r.operations).find((o) => o.id === "authorize_2")!;
  expect([...dependencies(bundle, op).lookups.keys()]).toEqual(["folder_admins"]);
});

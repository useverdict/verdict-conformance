import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { evaluateBundle } from "@useverdict/oracle";
import type {
  GroundValue,
  RuleTerm,
  SemanticBundle,
  ConditionAst,
  RuleAst,
} from "@useverdict/oracle";
import {
  evaluateBatchWithSouffle,
  evaluateBatchWithSouffleAsync,
  evaluateWithSouffle,
} from "../src/index.js";
const entity = (id: string): GroundValue => ({ kind: "identity", entityType: "Node", id });
const str = (value: string): GroundValue => ({ kind: "string", value });
const variable = (name: string): RuleTerm => ({ kind: "var", name, typeName: "Node" });
const constant = (value: GroundValue): RuleTerm => ({ kind: "const", value });
const atom = (predicate: string, ...terms: RuleTerm[]): ConditionAst => ({
  kind: "atom",
  predicate,
  terms,
});
const and = (...items: ConditionAst[]): ConditionAst => ({ kind: "and", items });
const rule = (predicate: string, terms: RuleTerm[], body?: ConditionAst): RuleAst => ({
  id: predicate,
  head: { predicate, terms },
  body,
});
const x = variable("x"),
  y = variable("y"),
  z = variable("z");
function fixture(): SemanticBundle {
  return {
    version: 1,
    seed: "test",
    level: "deductive",
    capabilities: ["core-deductive"],
    declarations: {
      entities: ["Node"],
      predicates: [
        { name: "edge", argTypes: ["Node", "Node"], kind: "fact", acceptContext: true },
        { name: "reach", argTypes: ["Node", "Node"], kind: "derived" },
        { name: "step", argTypes: ["Node", "Node"], kind: "derived" },
        { name: "blocked", argTypes: ["Node", "Node"], kind: "fact" },
      ],
      globals: [],
      tables: [],
    },
    rules: {
      helpers: [
        rule("reach", [x, y], atom("edge", x, y)),
        rule("step", [x, z], and(atom("reach", x, y), atom("edge", y, z))),
        rule("reach", [x, y], atom("step", x, y)),
      ],
      allows: [
        rule(
          "allow",
          [x, constant(str("read")), y],
          and(atom("reach", x, y), {
            kind: "not",
            predicate: "blocked",
            terms: [y, { kind: "wildcard" }],
          }),
        ),
      ],
      denies: [rule("deny", [constant(entity("a")), constant(str("read")), constant(entity("a"))])],
    },
    renderedPolicyVd: "",
    groundFacts: [
      { predicate: "edge", terms: [entity("a"), entity("b")] },
      { predicate: "edge", terms: [entity("b"), entity("a")] },
      { predicate: "edge", terms: [entity("b"), entity("c")] },
      { predicate: "blocked", terms: [entity("c"), entity("a")] },
    ],
    physicalTables: [],
    requests: [
      {
        id: "r",
        runtimeBindings: {},
        contextFacts: [],
        operations: [
          {
            id: "q",
            kind: "query",
            predicate: "reach",
            args: [{ bound: entity("a") }, { free: "resource" }],
          },
          {
            id: "enum",
            kind: "enumerate",
            actor: entity("a"),
            action: "read",
            resourceType: "Node",
          },
          { id: "a", kind: "authorize", actor: entity("a"), action: "read", resource: entity("a") },
          {
            id: "f",
            kind: "filter",
            actor: entity("a"),
            action: "read",
            candidates: [entity("b"), entity("c"), entity("b"), entity("a")],
          },
          {
            id: "s",
            kind: "sql.exists",
            correlated: true,
            actor: entity("a"),
            action: "read",
            candidateDomain: [entity("c"), entity("b"), entity("b")],
          },
        ],
      },
    ],
  };
}
test("closes cyclic mutual recursion across strata and applies wildcard negation and deny dominance", () => {
  const results = evaluateWithSouffle(fixture())[0]!.operations.map((o) => o.result);
  expect(results).toEqual([
    { kind: "tuples", tuples: [[entity("a")], [entity("b")], [entity("c")]] },
    { kind: "values", values: [entity("b")] },
    { kind: "boolean", value: false },
    { kind: "values", values: [entity("b"), entity("b")] },
    { kind: "values", values: [entity("b")] },
  ]);
});
test("projects entity cells, filters NULL and where conditions, and deduplicates rows", () => {
  const bundle = fixture();
  bundle.level = "physical-sql";
  bundle.declarations.tables = [
    {
      predicate: "edge",
      tableName: "links",
      columns: [
        { column: "src", termType: "Node" },
        { column: "dst", termType: "Node" },
      ],
      where: { kind: "cmp", column: "active", op: "eq", value: { kind: "bool", value: true } },
    },
  ];
  const row = {
    src: str("a"),
    dst: { kind: "identity", entityType: "Other", id: "b" } as GroundValue,
    active: { kind: "bool", value: true } as GroundValue,
  };
  bundle.physicalTables = [
    {
      tableName: "links",
      columns: ["src", "dst", "active"].map((name) => ({ name, sqlType: "text", nullable: true })),
      rows: [
        row,
        row,
        { ...row, dst: null },
        { ...row, active: null },
        { ...row, active: { kind: "bool", value: false } },
      ],
    },
  ];
  bundle.groundFacts = [];
  expect(evaluateWithSouffle(bundle)).toEqual(evaluateBundle(bundle));
});
test("binds equality and isolates requests with context facts", () => {
  const bundle = fixture();
  bundle.rules.helpers.push(
    rule(
      "reach",
      [x, y],
      and({ kind: "cmp", op: "eq", left: y, right: constant(entity("d")) }, atom("edge", x, y)),
    ),
  );
  bundle.requests.push({
    ...bundle.requests[0]!,
    id: "second",
    contextFacts: [{ predicate: "edge", terms: [entity("a"), entity("d")] }],
  });
  const results = evaluateWithSouffle(bundle);
  expect(results[0]!.operations[0]!.result).toEqual({
    kind: "tuples",
    tuples: [[entity("a")], [entity("b")], [entity("c")]],
  });
  expect(results[1]!.operations[0]!.result).toEqual({
    kind: "tuples",
    tuples: [[entity("a")], [entity("b")], [entity("c")], [entity("d")]],
  });
});

test("compares native int64 and timestamps and ranks arbitrary UTF-8 strings", () => {
  const bundle = fixture();
  const cases: [string, GroundValue[]][] = [
    [
      "int",
      [
        { kind: "int", value: "9223372036854775807" },
        { kind: "int", value: "-9223372036854775808" },
        { kind: "int", value: "0" },
      ],
    ],
    [
      "timestamptz",
      [
        { kind: "timestamptz", epochMicros: "9223372036854775807", iso: "later" },
        { kind: "timestamptz", epochMicros: "-9223372036854775808", iso: "earlier" },
      ],
    ],
    [
      "string",
      [str("\u{10000}"), str("\uE000"), str(""), str('tab\tline\nquote"backslash\\'), str("é")],
    ],
  ];
  for (const [type, items] of cases) {
    const first = type + "Input",
      second = type + "Ordered";
    bundle.declarations.predicates.push(
      { name: first, argTypes: [type], kind: "fact" },
      { name: second, argTypes: [type, type], kind: "derived" },
    );
    const a: RuleTerm = { kind: "var", name: "a", typeName: type };
    const b: RuleTerm = { kind: "var", name: "b", typeName: type };
    bundle.groundFacts.push(...items.map((value) => ({ predicate: first, terms: [value] })));
    bundle.rules.helpers.push(
      rule(
        second,
        [a, b],
        and(atom(first, a), atom(first, b), { kind: "cmp", op: "lt", left: a, right: b }),
      ),
    );
    bundle.requests[0]!.operations.push({
      id: second,
      kind: "query",
      predicate: second,
      args: [{ free: "a" }, { free: "b" }],
    });
  }
  expect(evaluateWithSouffle(bundle)).toEqual(evaluateBundle(bundle));
});

test("uses request globals, disjunction, equality binding and typed query variable joins", () => {
  const bundle = fixture();
  bundle.declarations.globals.push({ name: "target", typeName: "Node" });
  bundle.declarations.predicates.push({
    name: "chain",
    argTypes: ["Node", "Node"],
    kind: "derived",
  });
  bundle.rules.helpers.push(
    rule("chain", [x, y], atom("reach", x, y)),
    rule("chain", [x, z], and(atom("chain", x, y), atom("edge", y, z))),
  );
  bundle.declarations.predicates.push({
    name: "selected",
    argTypes: ["Node", "Node"],
    kind: "derived",
  });
  bundle.rules.helpers.push(
    rule("selected", [x, y], {
      kind: "or",
      items: [
        and(atom("edge", x, y), {
          kind: "cmp",
          op: "eq",
          left: y,
          right: { kind: "global", name: "target", typeName: "Node" },
        }),
        and(
          {
            kind: "cmp",
            op: "eq",
            left: x,
            right: { kind: "global", name: "target", typeName: "Node" },
          },
          { kind: "cmp", op: "eq", left: y, right: x },
        ),
      ],
    }),
  );
  const request = bundle.requests[0]!;
  request.runtimeBindings = { target: entity("a") };
  request.operations.push({
    id: "chain",
    kind: "query",
    predicate: "chain",
    args: [{ free: "a" }, { free: "b" }],
  });
  request.operations.push(
    {
      id: "joined",
      kind: "query",
      predicate: "selected",
      args: [{ free: "same" }, { free: "same" }],
    },
    {
      id: "sql",
      kind: "sql.enumerate",
      actor: entity("a"),
      action: "read",
      resourceType: "Node",
      candidateDomain: [entity("b"), entity("c"), entity("b")],
    },
  );
  bundle.requests.push({ ...request, id: "second", runtimeBindings: { target: entity("b") } });
  expect(evaluateWithSouffle(bundle)).toEqual(evaluateBundle(bundle));
});

test("stdio preserves request IDs and recovers after invalid input", () => {
  const bundle = fixture();
  const worker = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--stdio"], {
    cwd: new URL("../", import.meta.url),
    input:
      JSON.stringify({ id: "bad", bundle: {} }) +
      "\n" +
      JSON.stringify({ id: "good", bundle }) +
      "\n",
    encoding: "utf8",
  });
  expect(worker.status, worker.stderr).toBe(0);
  expect(
    worker.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([
    { id: "bad", ok: false, error: { code: "INVALID_BUNDLE", message: "Invalid bundle header" } },
    { id: "good", ok: true, requests: evaluateBundle(bundle) },
  ]);
});

test("evaluates nullable where alternatives and unions mappings with context", () => {
  const bundle = fixture();
  bundle.level = "physical-sql";
  bundle.groundFacts = [];
  bundle.declarations.tables = ["links", "other"].map((tableName) => ({
    predicate: "edge",
    tableName,
    columns: [
      { column: "src", termType: "Node" },
      { column: "dst", termType: "Node" },
    ],
    where: {
      kind: "or",
      items: [
        { kind: "is_null", column: "flag" },
        {
          kind: "and",
          items: [
            { kind: "is_not_null", column: "flag" },
            { kind: "cmp", column: "rank", op: "gte", value: { kind: "int", value: "0" } },
          ],
        },
      ],
    },
  }));
  const columns = ["src", "dst", "flag", "rank"].map((name) => ({
    name,
    sqlType: "text",
    nullable: true,
  }));
  const row = { src: str("a"), dst: str("b"), flag: null, rank: null };
  bundle.physicalTables = [
    {
      tableName: "links",
      columns,
      rows: [
        row,
        row,
        { ...row, dst: null },
        { ...row, dst: str("c"), flag: str("x") },
        { ...row, dst: str("d"), flag: str("x"), rank: { kind: "int", value: "0" } },
      ],
    },
    {
      tableName: "other",
      columns,
      rows: [
        { ...row, dst: str("e") },
        { ...row, src: null },
      ],
    },
  ];
  bundle.requests[0]!.contextFacts = [{ predicate: "edge", terms: [entity("a"), entity("f")] }];
  bundle.requests[0]!.operations.push({
    id: "filter-order",
    kind: "filter",
    actor: entity("a"),
    action: "read",
    candidates: [entity("f"), entity("b"), entity("e"), entity("f"), entity("c"), entity("d")],
  });
  expect(evaluateWithSouffle(bundle)).toEqual(evaluateBundle(bundle));
});

test("keeps typed identities distinct and evaluates nullary predicates", () => {
  const bundle = fixture();
  bundle.declarations.entities.push("Other");
  bundle.declarations.predicates.push(
    { name: "other", argTypes: ["Other"], kind: "fact" },
    { name: "ready", argTypes: [], kind: "derived" },
    { name: "missing", argTypes: [], kind: "fact" },
  );
  const other: GroundValue = { kind: "identity", entityType: "Other", id: "a" };
  bundle.groundFacts.push({ predicate: "other", terms: [other] });
  bundle.rules.helpers.push(rule("ready", [], { kind: "not", predicate: "missing", terms: [] }));
  bundle.rules.allows.push(
    rule("allow", [constant(other), constant(str("read")), constant(entity("c"))], atom("ready")),
  );
  bundle.requests[0]!.operations.push(
    { id: "other", kind: "authorize", actor: other, action: "read", resource: entity("c") },
    { id: "node", kind: "authorize", actor: entity("a"), action: "read", resource: entity("c") },
    { id: "ready", kind: "query", predicate: "ready", args: [] },
    { id: "missing", kind: "query", predicate: "missing", args: [] },
  );
  expect(evaluateWithSouffle(bundle)).toEqual(evaluateBundle(bundle));
});

test("normalizes timestamp aliases and negative epochs before decoding", () => {
  const bundle = fixture();
  bundle.declarations.predicates.push({ name: "times", argTypes: ["timestamptz"], kind: "fact" });
  bundle.groundFacts.push(
    ...[
      { kind: "timestamptz", epochMicros: "0", iso: "1970-01-01T01:00:00+01:00" },
      { kind: "timestamptz", epochMicros: "0", iso: "1970-01-01T00:00:00Z" },
      { kind: "timestamptz", epochMicros: "-1", iso: "ignored" },
    ].map((value) => ({ predicate: "times", terms: [value as GroundValue] })),
  );
  bundle.requests[0]!.operations = [
    { id: "t", kind: "query", predicate: "times", args: [{ free: "t" }] },
  ];
  expect(evaluateWithSouffle(bundle)[0]!.operations[0]!.result).toEqual({
    kind: "tuples",
    tuples: [
      [{ kind: "timestamptz", epochMicros: "-1", iso: "1969-12-31T23:59:59.999999Z" }],
      [{ kind: "timestamptz", epochMicros: "0", iso: "1970-01-01T00:00:00Z" }],
    ],
  });
});

test("does not read inherited properties for missing physical cells", () => {
  const bundle = fixture();
  bundle.level = "physical-sql";
  bundle.groundFacts = [];
  bundle.declarations.tables = [
    {
      predicate: "edge",
      tableName: "links",
      columns: [
        { column: "src", termType: "Node" },
        { column: "dst", termType: "Node" },
      ],
      where: { kind: "is_null", column: "constructor" },
    },
  ];
  bundle.physicalTables = [
    {
      tableName: "links",
      columns: ["src", "dst", "constructor"].map((name) => ({
        name,
        sqlType: "text",
        nullable: true,
      })),
      rows: [
        {},
        { src: str("a"), dst: str("b") },
        { src: str("a"), dst: str("c"), constructor: str("present") },
      ],
    },
  ];
  expect(evaluateWithSouffle(bundle)[0]!.operations[1]!.result).toEqual({
    kind: "values",
    values: [entity("b")],
  });
});

test("isolates relations and domains across batched bundles sharing predicate names", async () => {
  const first = fixture();
  const second = fixture();
  second.seed = "test-2";
  second.groundFacts = [{ predicate: "edge", terms: [entity("a"), entity("z")] }];
  second.rules.denies = [];
  second.requests[0]!.operations = [
    { id: "enum", kind: "enumerate", actor: entity("a"), action: "read", resourceType: "Node" },
    { id: "a", kind: "authorize", actor: entity("a"), action: "read", resource: entity("z") },
    { id: "b", kind: "authorize", actor: entity("a"), action: "read", resource: entity("b") },
  ];
  const expected = [evaluateBundle(first), evaluateBundle(second)];
  expect(evaluateBatchWithSouffle([first, second])).toEqual(expected);
  expect(await evaluateBatchWithSouffleAsync([first, second])).toEqual(expected);
});

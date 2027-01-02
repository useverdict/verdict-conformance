import { expect, test } from "vitest";
import { compareGroundValues } from "../src/index.js";

test("orders signed integers numerically", () => {
  expect(
    compareGroundValues(
      { kind: "int", value: "-9223372036854775808" },
      { kind: "int", value: "9223372036854775807" },
    ),
  ).toBeLessThan(0);
});

import { evaluateBundle, projectTables, validateSemanticBundle } from "../src/index.js";
import type { GroundValue, RuleTerm, SemanticBundle, ConditionAst, RuleAst } from "../src/index.js";
import { spawnSync } from "node:child_process";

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
  const results = evaluateBundle(fixture())[0]!.operations.map((o) => o.result);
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
  expect(projectTables(bundle)).toEqual([{ predicate: "edge", terms: [entity("a"), entity("b")] }]);
  bundle.groundFacts = [];
  const table = bundle.physicalTables[0]!;
  table.columns[0]!.sqlType = "bigint";
  expect(() => validateSemanticBundle(bundle)).toThrow("Invalid physical type");
  table.columns[0]!.sqlType = "text";
  table.rows[0]!.src = { kind: "int", value: "1" };
  expect(() => validateSemanticBundle(bundle)).toThrow("Invalid entity cell");
  expect(projectTables(bundle)[0]!.terms[0]).toEqual({ kind: "int", value: "1" });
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
  const results = evaluateBundle(bundle);
  expect(results[0]!.operations[0]!.result).toEqual({
    kind: "tuples",
    tuples: [[entity("a")], [entity("b")], [entity("c")]],
  });
  expect(results[1]!.operations[0]!.result).toEqual({
    kind: "tuples",
    tuples: [[entity("a")], [entity("b")], [entity("c")], [entity("d")]],
  });
});
test("compares timestamps by epoch and strings by UTF-8 bytes", () => {
  expect(
    compareGroundValues(
      { kind: "timestamptz", epochMicros: "-1", iso: "z" },
      { kind: "timestamptz", epochMicros: "1", iso: "a" },
    ),
  ).toBeLessThan(0);
  expect(compareGroundValues(str("\uE000"), str("\u{10000}"))).toBeLessThan(0);
});
test("rejects negative cycles and out-of-range integers", () => {
  const bundle = fixture();
  bundle.rules.helpers.push(
    rule(
      "reach",
      [x, y],
      and(atom("edge", x, y), { kind: "not", predicate: "reach", terms: [x, y] }),
    ),
  );
  expect(() => validateSemanticBundle(bundle)).toThrow("Unstratified");
  bundle.rules.helpers.pop();
  bundle.groundFacts[0]!.terms[0] = { kind: "int", value: "9223372036854775808" };
  expect(() => validateSemanticBundle(bundle)).toThrow("int64");
});
test("stdio returns one response per line and continues after an invalid bundle", () => {
  const bundle = fixture();
  const worker = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "--stdio"], {
    input:
      JSON.stringify({ id: "bad", bundle: {} }) +
      "\n" +
      JSON.stringify({ id: "good", bundle }) +
      "\n",
    encoding: "utf8",
    cwd: new URL("../", import.meta.url),
  });
  expect(worker.status, worker.stderr).toBe(0);
  expect(worker.stdout, worker.stderr).not.toBe("");
  const responses = worker.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(responses).toEqual([
    { id: "bad", ok: false, error: { code: "INVALID_BUNDLE", message: "Invalid bundle header" } },
    { id: "good", ok: true, requests: evaluateBundle(bundle) },
  ]);
});

test.each([
  [
    "entities string",
    (bundle: SemanticBundle) => Object.assign(bundle.declarations, { entities: "Node" }),
    "Invalid entities",
  ],
  [
    "array bindings",
    (bundle: SemanticBundle) => Object.assign(bundle.requests[0]!, { runtimeBindings: [] }),
    "Invalid runtime bindings",
  ],
  [
    "null body",
    (bundle: SemanticBundle) => Object.assign(bundle.rules.denies[0]!, { body: null }),
    "Invalid condition",
  ],
  [
    "non-object row",
    (bundle: SemanticBundle) =>
      Object.assign(bundle, {
        level: "physical-sql",
        groundFacts: [],
        physicalTables: [{ tableName: "links", columns: [], rows: [42] }],
      }),
    "Invalid table row",
  ],
  [
    "missing rule group",
    (bundle: SemanticBundle) => Reflect.deleteProperty(bundle.rules, "denies"),
    "Invalid rule groups",
  ],
  [
    "mixed levels",
    (bundle: SemanticBundle) =>
      Object.assign(bundle, { physicalTables: [{ tableName: "links", columns: [], rows: [] }] }),
    "Invalid deductive bundle",
  ],
  [
    "duplicate tables",
    (bundle: SemanticBundle) =>
      Object.assign(bundle, {
        level: "physical-sql",
        groundFacts: [],
        physicalTables: [
          { tableName: "links", columns: [], rows: [] },
          { tableName: "links", columns: [], rows: [] },
        ],
      }),
    "Duplicate table name",
  ],
] as const)("rejects malformed wire shape: %s", (_name, mutate, message) => {
  const bundle = fixture();
  mutate(bundle);
  expect(() => validateSemanticBundle(bundle)).toThrow(message);
});

test("rejects conflicting variable types across a rule head and body", () => {
  const bundle = fixture();
  bundle.declarations.predicates.push({ name: "numbers", argTypes: ["int"], kind: "fact" });
  bundle.rules.helpers.push(
    rule(
      "reach",
      [x, y],
      and(atom("edge", x, y), atom("numbers", { kind: "var", name: "x", typeName: "int" })),
    ),
  );
  expect(() => validateSemanticBundle(bundle)).toThrow("Conflicting variable type");
});

test.each([
  ["eq", str("1"), { kind: "int", value: "1" }, "Comparison operand types must match"],
  ["neq", str("1"), { kind: "int", value: "1" }, "Comparison operand types must match"],
  ["lt", entity("a"), entity("b"), "Invalid ordering comparison type"],
  [
    "gte",
    { kind: "bool", value: true },
    { kind: "bool", value: false },
    "Invalid ordering comparison type",
  ],
] as const)("rejects invalid comparison %s", (op, left, right, message) => {
  const bundle = fixture();
  bundle.rules.denies[0]!.body = { kind: "cmp", op, left: constant(left), right: constant(right) };
  expect(() => validateSemanticBundle(bundle)).toThrow(message);
});

test("canonicalizes timestamp aliases and negative epochs in query results", () => {
  const bundle = fixture();
  bundle.declarations.predicates.push({
    name: "timestamps",
    argTypes: ["timestamptz"],
    kind: "fact",
  });
  const values: GroundValue[] = [
    { kind: "timestamptz", epochMicros: "0", iso: "1970-01-01T01:00:00+01:00" },
    { kind: "timestamptz", epochMicros: "0", iso: "1970-01-01T00:00:00Z" },
    { kind: "timestamptz", epochMicros: "-1", iso: "1969-12-31T23:59:59.999999Z" },
    { kind: "timestamptz", epochMicros: "-1000000", iso: "ignored" },
    { kind: "timestamptz", epochMicros: "9223372036854775807", iso: "ignored" },
    { kind: "timestamptz", epochMicros: "-9223372036854775808", iso: "ignored" },
  ];
  bundle.groundFacts.push(...values.map((value) => ({ predicate: "timestamps", terms: [value] })));
  bundle.requests[0]!.operations = [
    { id: "t", kind: "query", predicate: "timestamps", args: [{ free: "t" }] },
  ];
  expect(evaluateBundle(bundle)[0]!.operations[0]!.result).toEqual({
    kind: "tuples",
    tuples: [
      [
        {
          kind: "timestamptz",
          epochMicros: "-9223372036854775808",
          iso: "-290308-12-21T19:59:05.224192Z",
        },
      ],
      [{ kind: "timestamptz", epochMicros: "-1000000", iso: "1969-12-31T23:59:59Z" }],
      [{ kind: "timestamptz", epochMicros: "-1", iso: "1969-12-31T23:59:59.999999Z" }],
      [{ kind: "timestamptz", epochMicros: "0", iso: "1970-01-01T00:00:00Z" }],
      [
        {
          kind: "timestamptz",
          epochMicros: "9223372036854775807",
          iso: "+294247-01-10T04:00:54.775807Z",
        },
      ],
    ],
  });
});

test.each(["001", "-0"])("rejects a noncanonical int64 wire value %s", (value) => {
  const bundle = fixture();
  bundle.declarations.predicates.push({ name: "ints", argTypes: ["int"], kind: "fact" });
  bundle.groundFacts.push({ predicate: "ints", terms: [{ kind: "int", value }] });
  expect(() => validateSemanticBundle(bundle)).toThrow("Invalid int64");
});

test.each(["allow", "deny"])("rejects reserved predicate declaration %s", (name) => {
  const bundle = fixture();
  bundle.declarations.predicates.push({ name, argTypes: ["Node", "string", "Node"], kind: "fact" });
  expect(() => validateSemanticBundle(bundle)).toThrow("Reserved authorization predicate");
});

test("treats absent constructor columns as null during physical projection", () => {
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
  expect(projectTables(bundle)).toEqual([{ predicate: "edge", terms: [entity("a"), entity("b")] }]);
  bundle.declarations.tables[0]!.columns[0]!.column = "constructor";
  expect(projectTables(bundle)).toEqual([]);
});

test("checks grounded witnesses in order and permits omission for comparison-only paths", async () => {
  const { verifyProofWitness } = await import("../src/index.js");
  const bundle = fixture();
  const goal = { predicate: "reach", terms: [entity("a"), entity("b")] };
  const op = { id: "proof", kind: "prove", ...goal } as const;
  const request = bundle.requests[0]!;
  request.operations = [op];
  const check = (steps: typeof bundle.groundFacts, value = true) =>
    verifyProofWitness(bundle, request, op, { kind: "proof", value, steps });
  const edge = bundle.groundFacts[0]!;
  expect(check([edge, goal])).toBe(true);
  const back = bundle.groundFacts[1]!;
  const cycle = { predicate: "step", terms: [entity("a"), entity("a")] };
  const self = { predicate: "reach", terms: cycle.terms };
  const alternative = { predicate: "step", terms: goal.terms };
  expect(check([edge, goal, back, cycle, self, alternative])).toBe(true);
  expect(check([cycle, self, alternative, goal])).toBe(false);
  expect(check([edge, goal, { predicate: "reach", terms: [entity("c"), entity("a")] }])).toBe(
    false,
  );
  expect(check([goal, edge])).toBe(false);
  expect(check([edge])).toBe(false);
  expect(check([])).toBe(false);
  expect(check([], false)).toBe(false);
  bundle.rules.helpers[0]!.body = and(atom("edge", x, y), {
    kind: "cmp",
    op: "eq",
    left: x,
    right: x,
  });
  expect(check([])).toBe(true);
  expect(check([goal])).toBe(false);
});

test("general helpers extend facts and require globals only along reachable dependencies", () => {
  const bundle = fixture();
  Object.assign(bundle, { profile: "general" });
  bundle.rules.allows = [];
  bundle.rules.denies = [];
  bundle.declarations.globals.push({ name: "target", typeName: "Node" });
  bundle.rules.helpers.push(
    rule("edge", [constant(entity("d")), { kind: "global", name: "target", typeName: "Node" }]),
  );
  const request = bundle.requests[0]!;
  const query = request.operations[0]!;
  request.operations = [
    { kind: "query", id: "q", predicate: "blocked", args: [{ free: "a" }, { free: "b" }] },
  ];
  expect(() => evaluateBundle(bundle)).not.toThrow();
  request.operations = [query];
  expect(() => evaluateBundle(bundle)).toThrow("Missing global");
  request.runtimeBindings = { target: entity("a") };
  expect(() => evaluateBundle(bundle)).not.toThrow();
});

import { evaluateScript } from "../src/index.js";
test("tag deletion, policy replacement and snapshot-local bindings preserve independent owners", () => {
  const policy = fixture();
  policy.requests = [];
  policy.declarations.globals = [{ name: "actor", typeName: "Node" }];
  const actor: RuleTerm = { kind: "global", name: "actor", typeName: "Node" };
  policy.rules.helpers = [rule("reach", [actor, y], atom("edge", actor, y))];
  const a = entity("a"),
    b = entity("b"),
    c = entity("c");
  const query = {
    kind: "evaluate" as const,
    id: "q",
    operations: [
      { kind: "query" as const, id: "q", predicate: "reach", args: [{ free: "x" }, { free: "y" }] },
    ],
  };
  const results = evaluateScript({
    version: 1,
    seed: "owners",
    steps: [
      { kind: "setPolicy", policy },
      { kind: "letGlobal", name: "actor", value: a },
      {
        kind: "mutate",
        inserts: [
          { predicate: "edge", terms: [a, b], tags: ["one", "two"] },
          { predicate: "edge", terms: [a, c], tags: [] },
        ],
        deletes: [
          { predicate: "edge", terms: [{ kind: "wildcard" }, { kind: "wildcard" }], tags: [] },
        ],
      },
      { kind: "mutate", deletes: [{ terms: [], tags: ["one"] }], inserts: [] },
      {
        ...query,
        runtimeBindings: { actor: b },
        contextFacts: [{ predicate: "edge", terms: [b, b] }],
      },
      query,
      { kind: "setPolicy", policy: { ...policy, groundFacts: [] } },
      query,
      { kind: "mutate", deletes: [{ terms: [], tags: ["two"] }], inserts: [] },
      query,
    ],
  });
  expect(results.map((row) => row.operations[0]!.result)).toEqual(
    [
      [
        [b, a],
        [b, b],
        [b, c],
      ],
      [
        [a, b],
        [a, c],
      ],
      [
        [a, b],
        [a, c],
      ],
      [[a, c]],
    ].map((tuples) => ({ kind: "tuples", tuples })),
  );
});

test.each(["allow", "deny"])(
  "general profile combines declared %s facts and helper rules",
  (name) => {
    const bundle = fixture();
    bundle.profile = "general";
    bundle.rules = {
      helpers: [rule(name, [constant(entity("b")), constant(str("read")), constant(entity("a"))])],
      allows: [],
      denies: [],
    };
    bundle.declarations.predicates.push({
      name,
      kind: "fact",
      argTypes: ["Node", "string", "Node"],
    });
    bundle.groundFacts.push({ predicate: name, terms: [entity("a"), str("read"), entity("b")] });
    bundle.requests[0]!.operations = [
      {
        id: "q",
        kind: "query",
        predicate: name,
        args: [{ free: "x" }, { bound: str("read") }, { free: "y" }],
      },
    ];
    expect(evaluateBundle(bundle)[0]!.operations[0]!.result).toEqual({
      kind: "tuples",
      tuples: [
        [entity("a"), entity("b")],
        [entity("b"), entity("a")],
      ],
    });
  },
);
test("configured fact-only validation rejects negative references to helpers", () => {
  const bundle = fixture();
  bundle.negation = "fact_only";
  bundle.rules.allows[0]!.body = and(atom("edge", x, y), {
    kind: "not",
    predicate: "reach",
    terms: [x, y],
  });
  expect(() => evaluateBundle(bundle)).toThrow("fact-only");
});

test.each(["allow", "deny", "authorize"])(
  "authorization rejects positive and negative %s body references",
  (predicate) => {
    for (const kind of ["atom", "not"] as const) {
      const bundle = fixture();
      if (predicate === "authorize")
        bundle.declarations.predicates.push({
          name: predicate,
          kind: "fact",
          argTypes: ["Node", "string", "Node"],
        });
      bundle.rules.helpers[0]!.body = and(atom("edge", x, y), {
        kind,
        predicate,
        terms: [x, constant(str("read")), y],
      });
      expect(() => validateSemanticBundle(bundle)).toThrow("terminal");
    }
  },
);

test("rejects a derived predicate in a data invariant", () => {
  const bundle = fixture();
  bundle.dataInvariants = [
    {
      id: "base",
      label: "base",
      rule: "assume reach(x, y) if edge(x, y)",
      negated: false,
      conclusion: [atom("reach", x, y)],
      premise: atom("edge", x, y),
    },
  ];
  expect(() => validateSemanticBundle(bundle)).toThrow(/base fact/);
});

import { holdsDataInvariants, verifyProofWitness, verifyGuardedResults } from "../src/index.js";
import type { ProofWitness, DataInvariantAst } from "../src/index.js";

test("validates each premise branch and distinguishes inactive context from stale facts", () => {
  const bundle = fixture();
  const inv: DataInvariantAst = {
    id: "same",
    label: "same",
    negated: false,
    rule: "assume x = y if edge(x, y)",
    conclusion: [{ kind: "cmp", op: "eq", left: x, right: y }],
    premise: atom("edge", x, y),
  };
  bundle.dataInvariants = [inv];
  const request = bundle.requests[0]!;
  expect(holdsDataInvariants(bundle, request)).toBe(true);
  request.contextFacts = [bundle.groundFacts[0]!];
  expect(holdsDataInvariants(bundle, request)).toBe(false);
  const results = evaluateBundle(bundle);
  results[0]!.operations.find((o) => o.id === "a")!.result = { kind: "boolean", value: true };
  expect(verifyGuardedResults(bundle, results)).toBe(true);
  request.contextFacts = [];
  expect(verifyGuardedResults(bundle, results)).toBe(false);
  for (const premise of [
    { kind: "or", items: [atom("edge", x, y), atom("edge", x, x)] },
    atom("edge", x, { kind: "global", name: "g", typeName: "Node" }),
  ] as ConditionAst[]) {
    expect(() =>
      validateSemanticBundle({ ...bundle, dataInvariants: [{ ...inv, premise }] }),
    ).toThrow();
  }
});

test("rejects forged metadata, repeated and uncited steps, and false certificates with citations", () => {
  const bundle = fixture();
  const request = bundle.requests[0]!;
  const fact = bundle.groundFacts[0]!;
  request.contextFacts = [fact];
  const inv: DataInvariantAst = {
    id: "copy",
    label: "copy",
    rule: "assume edge(x, y) if edge(x, y)",
    negated: false,
    conclusion: [atom("edge", x, y)],
    premise: atom("edge", x, y),
  };
  bundle.dataInvariants = [inv];
  const assumption = { id: inv.id, label: inv.label, rule: inv.rule };
  const step = { ...fact, assumedBy: "copy" };
  const goal = { ...fact, id: "proof", kind: "prove" as const };
  const witness: ProofWitness = {
    kind: "proof",
    value: true,
    steps: [fact],
    assumptions: [assumption],
  };
  const check = (patch: Partial<ProofWitness>) =>
    verifyProofWitness(bundle, request, goal, { ...witness, ...patch });
  expect(check({ steps: [step] })).toBe(false);
  expect(check({ steps: [] })).toBe(true);
  for (const patch of [
    { assumptions: [] },
    { assumptions: [assumption, assumption] },
    { assumptions: [{ ...assumption, rule: "forged" }] },
    { steps: [fact, fact] },
    { steps: [{ ...step, assumedBy: "missing" }] },
    { value: false, steps: [] },
  ])
    expect(check(patch)).toBe(false);
  request.contextFacts = [];
  expect(check({})).toBe(false);
});

test("a partial certificate cannot hide a fact that falsifies a negative premise", () => {
  const bundle = fixture();
  const request = bundle.requests[0]!;
  const fact = bundle.groundFacts[0]!;
  request.contextFacts = [fact];
  const inv: DataInvariantAst = {
    id: "copy",
    label: "copy",
    rule: "assume edge(x, y) if blocked(y, x) and not edge(x, y)",
    negated: false,
    conclusion: [atom("edge", x, y)],
    premise: and(atom("blocked", y, x), { kind: "not", predicate: "edge", terms: [x, y] }),
  };
  bundle.groundFacts = [fact, { predicate: "blocked", terms: [fact.terms[1]!, fact.terms[0]!] }];
  bundle.dataInvariants = [inv];
  const goal = { ...fact, id: "goal", kind: "prove" as const };
  expect(holdsDataInvariants(bundle, request)).toBe(true);
  expect(
    verifyProofWitness(bundle, request, goal, {
      kind: "proof",
      value: true,
      assumptions: [{ id: "copy", label: "copy", rule: inv.rule }],
      steps: [bundle.groundFacts.at(-1)!, { ...fact, assumedBy: "copy" }],
    }),
  ).toBe(false);
});

test("context elision replays a satisfied equality after the assumed member", () => {
  const bundle = fixture();
  const doc = entity("doc"),
    org = entity("org");
  const source = { predicate: "doc_org", terms: [doc, org] };
  const member = { predicate: "rls_tenant", terms: [org] };
  const goal = { kind: "prove" as const, id: "goal", predicate: "r", terms: [doc] };
  bundle.declarations.predicates = [
    { name: "doc_org", argTypes: ["Node", "Node"], kind: "fact" },
    { name: "rls_tenant", argTypes: ["Node"], kind: "fact", acceptContext: true },
    { name: "r", argTypes: ["Node"], kind: "derived" },
  ];
  const premise = and(atom("doc_org", x, y), atom("rls_tenant", z));
  const equality: ConditionAst = { kind: "cmp", op: "eq", left: y, right: z };
  const assumption = {
    id: "tenant",
    label: "tenant",
    rule: "assume y = z if doc_org(x, y) and rls_tenant(z)",
  };
  bundle.dataInvariants = [{ ...assumption, negated: false, conclusion: [equality], premise }];
  bundle.rules = { helpers: [rule("r", [x], and(premise, equality))], allows: [], denies: [] };
  bundle.groundFacts = [source];
  const request = { id: "req", operations: [goal], contextFacts: [member], runtimeBindings: {} };
  bundle.requests = [request];
  const witness: ProofWitness = {
    kind: "proof",
    value: true,
    steps: [source, { ...member, assumedBy: "tenant" }, goal],
    assumptions: [assumption],
  };
  expect(verifyProofWitness(bundle, request, goal, witness)).toBe(true);
  expect(verifyProofWitness(bundle, request, goal, { ...witness, steps: [source, goal] })).toBe(
    false,
  );
  expect(verifyProofWitness(bundle, request, goal, { kind: "proof", value: true, steps: [] })).toBe(
    true,
  );
  const other = { predicate: "rls_tenant", terms: [entity("other")] };
  request.contextFacts.push(other);
  expect(
    verifyProofWitness(bundle, request, goal, {
      kind: "proof",
      value: true,
      steps: [source, other, goal],
    }),
  ).toBe(false);
});

test("general authorize proofs ignore an unrelated allow helper global", () => {
  const bundle = fixture();
  bundle.profile = "general";
  bundle.declarations.globals = [{ name: "target", typeName: "Node" }];
  bundle.declarations.predicates.push(
    { name: "allow", kind: "derived", argTypes: ["Node"] },
    { name: "authorize", kind: "fact", argTypes: ["Node"] },
  );
  bundle.rules = {
    helpers: [rule("allow", [{ kind: "global", name: "target", typeName: "Node" }])],
    allows: [],
    denies: [],
  };
  const goal = { kind: "prove" as const, id: "goal", predicate: "authorize", terms: [entity("a")] };
  bundle.groundFacts = [{ predicate: "authorize", terms: goal.terms }];
  bundle.requests = [{ id: "req", operations: [goal], contextFacts: [], runtimeBindings: {} }];
  expect(evaluateBundle(bundle)[0]!.operations[0]!.result).toEqual({
    kind: "boolean",
    value: true,
  });
});

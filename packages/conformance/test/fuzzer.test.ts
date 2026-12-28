import { expect, test } from "vitest";
import { evaluateBundle, validateSemanticBundle } from "@useverdict/oracle";
import type {
  ConditionAst,
  GroundValue,
  RequestResult,
  SemanticBundle,
  WhereAst,
} from "@useverdict/oracle";
import {
  countDataItems,
  countRules,
  diffRequestResults,
  generateBundle,
  renderPolicyVd,
  shrinkBundle,
} from "../src/index.js";

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function collectConditions(
  cond: ConditionAst | undefined,
  acc: ConditionAst[] = [],
): ConditionAst[] {
  if (!cond) return acc;
  acc.push(cond);
  if (cond.kind === "and" || cond.kind === "or") {
    for (const item of cond.items) collectConditions(item, acc);
  }
  return acc;
}

function collectWhereNodes(where: WhereAst | undefined, acc: WhereAst[] = []): WhereAst[] {
  if (!where) return acc;
  acc.push(where);
  if (where.kind === "and" || where.kind === "or") {
    for (const item of where.items) collectWhereNodes(item, acc);
  }
  return acc;
}

function hasBareUnmappedFactDeclare(renderedPolicyVd: string): boolean {
  return renderedPolicyVd
    .split("\n")
    .some((line) => /^declare [a-z][a-zA-Z0-9_]*\(/.test(line.trim()));
}

function withDroppedDeny(bundle: SemanticBundle): RequestResult[] {
  return evaluateBundle({
    ...bundle,
    rules: { ...bundle.rules, denies: [] },
  });
}

function withNullMappedCellCoercedToFallback(bundle: SemanticBundle): RequestResult[] {
  const mappedColumnsByTable = new Map<string, Map<string, string>>();
  for (const mapping of bundle.declarations.tables) {
    const colMap = mappedColumnsByTable.get(mapping.tableName) ?? new Map<string, string>();
    for (const col of mapping.columns) colMap.set(col.column, col.termType);
    mappedColumnsByTable.set(mapping.tableName, colMap);
  }
  const mutated: SemanticBundle = {
    ...bundle,
    physicalTables: bundle.physicalTables.map((table) => {
      const colMap = mappedColumnsByTable.get(table.tableName);
      if (!colMap) return table;
      return {
        ...table,
        rows: table.rows.map((row) => {
          const nextRow = { ...row };
          for (const [colName, termType] of colMap) {
            if (nextRow[colName] == null) {
              const fallback: GroundValue =
                termType === "int"
                  ? { kind: "int", value: "0" }
                  : termType === "bool"
                    ? { kind: "bool", value: false }
                    : termType === "timestamptz"
                      ? { kind: "timestamptz", epochMicros: "0", iso: "1970-01-01T00:00:00Z" }
                      : { kind: "string", value: "null_fallback" };
              nextRow[colName] = fallback;
            }
          }
          return nextRow;
        }),
      };
    }),
  };
  return evaluateBundle(mutated);
}

function withStaleGlobalBinding(bundle: SemanticBundle): RequestResult[] {
  if (bundle.requests.length < 2) return evaluateBundle(bundle);
  const firstBindings = bundle.requests[0]!.runtimeBindings;
  const mutated: SemanticBundle = {
    ...bundle,
    requests: bundle.requests.map((req, idx) =>
      idx === 0 ? req : { ...req, runtimeBindings: { ...firstBindings } },
    ),
  };
  return evaluateBundle(mutated);
}

test("generates deterministic, schema-valid Level 1 and Level 2 bundles satisfying Phase 2/3 parser and DDL invariants", () => {
  const seenCapabilities = new Set<string>();
  const seenOps = new Set<string>();
  let sawMultiTable = false;
  let sawWhereNull = false;
  let sawWhereNotNull = false;
  let sawWhereCmp = false;
  let sawOrRule = false;
  let sawNotWildcard = false;
  let sawRepeatedQueryVar = false;
  let sawUuidColumn = false;

  for (let i = 0; i < 80; i++) {
    const level = i < 40 ? "deductive" : "physical-sql";
    const seed = `gen-check-${i}`;
    const first = generateBundle({ seed, level });
    const second = generateBundle({ seed, level });
    expect(first).toEqual(second);
    expect(() => validateSemanticBundle(first)).not.toThrow();
    expect(first.renderedPolicyVd).toBe(renderPolicyVd(first));

    for (const cap of first.capabilities) seenCapabilities.add(cap);

    // Default negation must be fact_only (no negated derived predicates)
    const derivedNames = new Set(
      first.declarations.predicates.filter((p) => p.kind === "derived").map((p) => p.name),
    );
    const allRules = [...first.rules.helpers, ...first.rules.allows, ...first.rules.denies];
    for (const name of derivedNames) {
      expect(
        allRules.some((rule) => rule.head.predicate === name),
        name,
      ).toBe(true);
    }
    for (const rule of allRules) {
      for (const cond of collectConditions(rule.body)) {
        if (cond.kind === "not") {
          expect(derivedNames.has(cond.predicate)).toBe(false);
        }
      }
    }

    // No duplicate bodyless constant allow/deny facts
    for (const group of [first.rules.allows, first.rules.denies]) {
      const bodylessKeys = new Set<string>();
      for (const rule of group) {
        if (rule.body === undefined) {
          const key = JSON.stringify([rule.head.predicate, rule.head.terms]);
          expect(bodylessKeys.has(key)).toBe(false);
          bodylessKeys.add(key);
        }
      }
    }

    // Non-empty identity IDs everywhere
    const checkNoEmptyIdentity = (val: GroundValue | null | undefined) => {
      if (val && val.kind === "identity") expect(val.id.length).toBeGreaterThan(0);
    };
    for (const fact of first.groundFacts) fact.terms.forEach(checkNoEmptyIdentity);
    for (const req of first.requests) {
      Object.values(req.runtimeBindings).forEach(checkNoEmptyIdentity);
      for (const fact of req.contextFacts) fact.terms.forEach(checkNoEmptyIdentity);
    }

    if (level === "physical-sql") {
      expect(first.renderedPolicyVd).toMatch(/^@database\("(postgres|sqlite)"\)/);
      expect(first.renderedPolicyVd).toContain("@table(");
      expect(hasBareUnmappedFactDeclare(first.renderedPolicyVd)).toBe(false);

      // Dialect exclusivity for core-mapped-pg vs core-mapped-sqlite
      const hasPg = first.capabilities.includes("core-mapped-pg");
      const hasSqlite = first.capabilities.includes("core-mapped-sqlite");
      expect(hasPg !== hasSqlite).toBe(true);
      if (hasSqlite) {
        expect(first.capabilities).not.toContain("pg-stdsql");
        expect(first.capabilities).not.toContain("aot-specialized");
        expect(first.capabilities).not.toContain("aot-shared");
        expect(first.capabilities).not.toContain("sql-inline");
        expect(first.capabilities).not.toContain("correlated");
      }

      const counts = new Map<string, number>();
      const tableMap = new Map(first.physicalTables.map((t) => [t.tableName, t]));
      for (const mapping of first.declarations.tables) {
        counts.set(mapping.predicate, (counts.get(mapping.predicate) ?? 0) + 1);
        for (const w of collectWhereNodes(mapping.where)) {
          if (w.kind === "is_null") sawWhereNull = true;
          if (w.kind === "is_not_null") sawWhereNotNull = true;
          if (w.kind === "cmp") {
            sawWhereCmp = true;
            expect(["eq", "neq"]).toContain(w.op);
          }
        }

        const table = tableMap.get(mapping.tableName)!;
        const colByName = new Map(table.columns.map((c) => [c.name, c]));

        // deleted_at sqlType matches timestamptz capability and dialect
        const deletedCol = colByName.get("deleted_at");
        if (deletedCol) {
          const wantTs = first.capabilities.includes("timestamptz") && hasPg;
          expect(deletedCol.sqlType).toBe(wantTs ? "timestamptz" : "text");
        }

        for (const mapped of mapping.columns) {
          const physCol = colByName.get(mapped.column)!;
          // int64-full on Postgres must use bigint
          if (mapped.termType === "int" && hasPg && first.capabilities.includes("int64-full")) {
            expect(physCol.sqlType).toBe("bigint");
          }
          // string scalar columns never use uuid
          if (mapped.termType === "string") {
            expect(physCol.sqlType).not.toBe("uuid");
          }
          // uuid columns must contain only valid lowercase canonical UUIDs when non-null
          if (physCol.sqlType === "uuid") {
            sawUuidColumn = true;
            expect(hasPg).toBe(true);
            for (const row of table.rows) {
              const cell = row[mapped.column];
              if (cell == null) continue;
              const raw =
                cell.kind === "identity" ? cell.id : cell.kind === "string" ? cell.value : "";
              expect(raw).toMatch(CANONICAL_UUID_RE);
            }
          }
        }
      }
      if ([...counts.values()].some((count) => count >= 2)) sawMultiTable = true;
    }

    const rulesJson = JSON.stringify(first.rules);
    if (rulesJson.includes('"kind":"or"')) sawOrRule = true;
    if (rulesJson.includes('"kind":"not"') && rulesJson.includes('"kind":"wildcard"'))
      sawNotWildcard = true;

    for (const req of first.requests) {
      for (const op of req.operations) {
        seenOps.add(op.kind);
        if (op.kind === "query") {
          const freeNames = op.args
            .filter((arg): arg is { free: string; typeName?: string } => "free" in arg)
            .map((arg) => arg.free);
          if (new Set(freeNames).size < freeNames.length) sawRepeatedQueryVar = true;
        }
      }
    }
  }

  expect(seenCapabilities).toContain("core-deductive");
  expect(seenCapabilities).toContain("core-mapped-pg");
  expect(seenCapabilities).toContain("core-mapped-sqlite");
  expect(seenCapabilities).toContain("timestamptz");
  expect(seenCapabilities).toContain("int64-full");
  expect(seenOps).toEqual(
    new Set(["authorize", "enumerate", "filter", "sql.exists", "sql.enumerate", "query"]),
  );
  expect(sawMultiTable).toBe(true);
  expect(sawWhereNull).toBe(true);
  expect(sawWhereNotNull).toBe(true);
  expect(sawWhereCmp).toBe(true);
  expect(sawOrRule).toBe(true);
  expect(sawNotWildcard).toBe(true);
  expect(sawRepeatedQueryVar).toBe(true);
  expect(sawUuidColumn).toBe(true);
});

test("renders always-quoted identity IDs and escaped control characters in .vd strings", () => {
  const bundle: SemanticBundle = {
    version: 1,
    seed: "render-escape",
    level: "deductive",
    capabilities: ["core-deductive"],
    declarations: {
      entities: ["User", "Document"],
      predicates: [],
      globals: [],
      tables: [],
    },
    rules: {
      helpers: [],
      allows: [
        {
          id: "ra_escape",
          head: {
            predicate: "allow",
            terms: [
              { kind: "const", value: { kind: "identity", entityType: "User", id: "alice" } },
              { kind: "const", value: { kind: "string", value: 'a\nb\rc\td"e\\f' } },
              {
                kind: "const",
                value: {
                  kind: "identity",
                  entityType: "Document",
                  id: "00000000-0000-0000-0000-000000000001",
                },
              },
            ],
          },
        },
      ],
      denies: [],
    },
    renderedPolicyVd: "",
    groundFacts: [],
    physicalTables: [],
    requests: [],
  };

  const rendered = renderPolicyVd(bundle);
  expect(rendered).toContain('User:"alice"');
  expect(rendered).toContain('Document:"00000000-0000-0000-0000-000000000001"');
  expect(rendered).toContain('"a\\nb\\rc\\td\\"e\\\\f"');
});

test("shrinks a large bundle exposing a dropped-deny fault down to <= 3 rules and <= 4 facts, verified by the oracle", async () => {
  const base = generateBundle({
    seed: "shrink-deny-base",
    level: "deductive",
    sizeProfile: "large",
  });
  const actor: GroundValue = { kind: "identity", entityType: "User", id: "same" };
  const resource: GroundValue = { kind: "identity", entityType: "Document", id: "same" };

  base.rules.allows.push({
    id: "ra_overlap",
    head: {
      predicate: "allow",
      terms: [
        { kind: "var", name: "u0", typeName: "User" },
        { kind: "const", value: { kind: "string", value: "read" } },
        { kind: "var", name: "d0", typeName: "Document" },
      ],
    },
    body: {
      kind: "atom",
      predicate: "direct",
      terms: [
        { kind: "var", name: "u0", typeName: "User" },
        { kind: "var", name: "d0", typeName: "Document" },
      ],
    },
  });
  base.rules.denies.push({
    id: "rd_overlap",
    head: {
      predicate: "deny",
      terms: [
        { kind: "const", value: actor },
        { kind: "const", value: { kind: "string", value: "read" } },
        { kind: "const", value: resource },
      ],
    },
  });
  base.groundFacts.push({ predicate: "direct", terms: [actor, resource] });
  base.requests[0]!.operations.push({
    id: "auth_overlap",
    kind: "authorize",
    actor,
    action: "read",
    resource,
  });

  expect(countRules(base)).toBeGreaterThanOrEqual(15);
  expect(countDataItems(base)).toBeGreaterThanOrEqual(40);
  expect(
    diffRequestResults("oracle", evaluateBundle(base), "buggy", withDroppedDeny(base)),
  ).not.toBeNull();

  let sawFreshVdCount = 0;
  {
    const shrunk = await shrinkBundle(base, {
      isFailing: (candidate) => {
        expect(candidate.renderedPolicyVd).toBe(renderPolicyVd(candidate));
        sawFreshVdCount++;
        return (
          diffRequestResults(
            "oracle",
            evaluateBundle(candidate),
            "buggy",
            withDroppedDeny(candidate),
          ) !== null
        );
      },
      verifyFinal: async (candidate) =>
        diffRequestResults(
          "oracle",
          evaluateBundle(candidate),
          "buggy",
          withDroppedDeny(candidate),
        ) !== null,
    });

    expect(sawFreshVdCount).toBeGreaterThan(0);
    expect(shrunk.stats.verified).toBe(true);
    expect(shrunk.stats.finalRules).toBeLessThanOrEqual(3);
    expect(shrunk.stats.finalDataItems).toBeLessThanOrEqual(4);
    expect(shrunk.stats.finalRequests).toBe(1);
    expect(() => validateSemanticBundle(shrunk.bundle)).not.toThrow();
  }
});

test("shrinks a large Level 2 bundle exposing an ignored-null mapped column fault down to <= 3 rules and <= 4 rows without bare unmapped declares", async () => {
  const base = generateBundle({
    seed: "shrink-null-base",
    level: "physical-sql",
    sizeProfile: "large",
  });
  const fallbackDoc: GroundValue = {
    kind: "identity",
    entityType: "Document",
    id: "null_fallback",
  };
  const actor: GroundValue = { kind: "identity", entityType: "User", id: "same" };

  const directMapping = base.declarations.tables.find((t) => t.predicate === "direct")!;
  directMapping.where = undefined;
  const directTable = base.physicalTables.find((t) => t.tableName === directMapping.tableName)!;
  directTable.rows.push({
    [directMapping.columns[0]!.column]: { kind: "string", value: "same" },
    [directMapping.columns[1]!.column]: null,
  });
  base.rules.allows.push({
    id: "ra_null_check",
    head: {
      predicate: "allow",
      terms: [
        { kind: "var", name: "u0", typeName: "User" },
        { kind: "const", value: { kind: "string", value: "read" } },
        { kind: "var", name: "d0", typeName: "Document" },
      ],
    },
    body: {
      kind: "atom",
      predicate: "direct",
      terms: [
        { kind: "var", name: "u0", typeName: "User" },
        { kind: "var", name: "d0", typeName: "Document" },
      ],
    },
  });
  base.requests[0]!.operations.push({
    id: "auth_null_doc",
    kind: "authorize",
    actor,
    action: "read",
    resource: fallbackDoc,
  });

  expect(countRules(base)).toBeGreaterThanOrEqual(15);
  expect(countDataItems(base)).toBeGreaterThanOrEqual(40);
  expect(
    diffRequestResults(
      "oracle",
      evaluateBundle(base),
      "buggy",
      withNullMappedCellCoercedToFallback(base),
    ),
  ).not.toBeNull();

  {
    const shrunk = await shrinkBundle(base, {
      isFailing: (candidate) => {
        expect(candidate.renderedPolicyVd).toBe(renderPolicyVd(candidate));
        expect(hasBareUnmappedFactDeclare(candidate.renderedPolicyVd)).toBe(false);
        return (
          diffRequestResults(
            "oracle",
            evaluateBundle(candidate),
            "buggy",
            withNullMappedCellCoercedToFallback(candidate),
          ) !== null
        );
      },
      verifyFinal: async (candidate) =>
        diffRequestResults(
          "oracle",
          evaluateBundle(candidate),
          "buggy",
          withNullMappedCellCoercedToFallback(candidate),
        ) !== null,
    });

    expect(shrunk.stats.verified).toBe(true);
    expect(shrunk.stats.finalRules).toBeLessThanOrEqual(3);
    expect(shrunk.stats.finalDataItems).toBeLessThanOrEqual(4);
    expect(hasBareUnmappedFactDeclare(shrunk.bundle.renderedPolicyVd)).toBe(false);
    expect(() => validateSemanticBundle(shrunk.bundle)).not.toThrow();
  }
});

test("shrinks a large multi-request bundle exposing stale second-request $global rebinding down to <= 3 rules and <= 4 rows, verified by the oracle", async () => {
  const base = generateBundle({
    seed: "shrink-global-base",
    level: "physical-sql",
    sizeProfile: "large",
  });
  const docA: GroundValue = { kind: "identity", entityType: "Document", id: "a" };
  const docB: GroundValue = { kind: "identity", entityType: "Document", id: "b" };
  const actor: GroundValue = { kind: "identity", entityType: "User", id: "same" };

  base.declarations.globals.push({ name: "target_doc", typeName: "Document" });
  base.requests[0]!.runtimeBindings.target_doc = docA;
  base.requests[1]!.runtimeBindings.target_doc = docB;
  base.rules.allows.push({
    id: "ra_global_target",
    head: {
      predicate: "allow",
      terms: [
        { kind: "const", value: actor },
        { kind: "const", value: { kind: "string", value: "read" } },
        { kind: "global", name: "target_doc", typeName: "Document" },
      ],
    },
  });
  base.requests[1]!.operations.push({
    id: "auth_second_global",
    kind: "authorize",
    actor,
    action: "read",
    resource: docB,
  });

  expect(countRules(base)).toBeGreaterThanOrEqual(15);
  expect(countDataItems(base)).toBeGreaterThanOrEqual(40);
  expect(
    diffRequestResults("oracle", evaluateBundle(base), "buggy", withStaleGlobalBinding(base)),
  ).not.toBeNull();

  {
    const shrunk = await shrinkBundle(base, {
      isFailing: (candidate) => {
        expect(candidate.renderedPolicyVd).toBe(renderPolicyVd(candidate));
        expect(hasBareUnmappedFactDeclare(candidate.renderedPolicyVd)).toBe(false);
        return (
          diffRequestResults(
            "oracle",
            evaluateBundle(candidate),
            "buggy",
            withStaleGlobalBinding(candidate),
          ) !== null
        );
      },
      verifyFinal: async (candidate) =>
        diffRequestResults(
          "oracle",
          evaluateBundle(candidate),
          "buggy",
          withStaleGlobalBinding(candidate),
        ) !== null,
    });

    expect(shrunk.stats.verified).toBe(true);
    expect(shrunk.stats.finalRequests).toBe(2);
    expect(shrunk.stats.finalRules).toBeLessThanOrEqual(3);
    expect(shrunk.stats.finalDataItems).toBeLessThanOrEqual(4);
    expect(hasBareUnmappedFactDeclare(shrunk.bundle.renderedPolicyVd)).toBe(false);
    expect(() => validateSemanticBundle(shrunk.bundle)).not.toThrow();
  }
});

test("samples bounded Horn lineage and indexed native and mixed storage", () => {
  const profiles = new Set<string>();
  const denyCounts = new Set<boolean>();
  const lengths = new Set<number>();
  for (let i = 0; i < 100; i++) {
    const bundle = generateBundle({
      seed: String(i),
      level: "physical-sql",
      dialect: "pg",
      mappedTimestamptzInt: true,
    });
    expect(
      bundle.declarations.predicates.every((p) => p.argTypes.length >= 1 && p.argTypes.length <= 3),
    ).toBe(true);
    const types = new Set<string>();
    for (const mapping of bundle.declarations.tables) {
      const table = bundle.physicalTables.find((t) => t.tableName === mapping.tableName)!;
      for (const col of mapping.columns) {
        expect(
          table.indexes?.some((idx) => idx.method === "btree" && idx.columns[0] === col.column),
        ).toBe(true);
        if (bundle.declarations.entities.includes(col.termType)) {
          const type = table.columns.find((c) => c.name === col.column)!.sqlType;
          types.add(type);
          expect(["text", "uuid"]).toContain(type);
        }
      }
    }
    profiles.add(types.size === 1 ? [...types][0]! : "mixed");
    const rules = [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies];
    const conditions = rules.flatMap((r) => collectConditions(r.body));
    if (conditions.every((c) => c.kind === "atom" || c.kind === "and")) {
      denyCounts.add(bundle.rules.denies.length > 0);
      expect(
        rules.some(
          (r) =>
            r.head.predicate === "has_role" &&
            r.head.terms.length === 3 &&
            collectConditions(r.body).some(
              (c) => c.kind === "atom" && c.predicate === "has_ancestor",
            ),
        ),
      ).toBe(true);
    }
    for (const c of conditions)
      if (c.kind === "or" && c.items.every((item) => item.kind === "cmp"))
        lengths.add(c.items.length);
  }
  expect(profiles).toEqual(new Set(["uuid", "text", "mixed"]));
  expect(denyCounts.size).toBe(2);
  expect(lengths).toEqual(new Set([2, 3, 4, 5, 6]));
});

test("bigint storage uses homogeneous integer columns and text entities", () => {
  let integerColumns = 0;
  for (let i = 0; i < 30; i++) {
    const bundle = generateBundle({
      seed: "bigint-" + i,
      level: "physical-sql",
      dialect: "pg",
      storageProfile: "bigint",
      mappedTimestamptzInt: true,
    });
    for (const table of bundle.physicalTables) {
      expect(table.columns.map((c) => c.sqlType)).not.toContain("integer");
      const mapping = bundle.declarations.tables.find((t) => t.tableName === table.tableName)!;
      for (const col of mapping.columns) {
        const type = table.columns.find((c) => c.name === col.column)!.sqlType;
        if (col.termType === "int") {
          integerColumns++;
          expect(type).toBe("bigint");
        } else if (bundle.declarations.entities.includes(col.termType)) expect(type).toBe("text");
      }
    }
  }
  expect(integerColumns).toBeGreaterThan(0);
});

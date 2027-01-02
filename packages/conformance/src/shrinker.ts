import { validateSemanticBundle } from "@useverdict/oracle";
import type { ConditionAst, RuleAst, SemanticBundle, WhereAst } from "@useverdict/oracle";
import { renderPolicyVd } from "./render-vd.js";

export type ShrinkStats = {
  initialRules: number;
  finalRules: number;
  initialDataItems: number;
  finalDataItems: number;
  initialRequests: number;
  finalRequests: number;
  attempts: number;
  verified: boolean;
};

export type ShrinkResult = {
  bundle: SemanticBundle;
  stats: ShrinkStats;
};

export type ShrinkOptions = {
  /** Returns true when the candidate still reproduces the target fault. */
  isFailing: (candidate: SemanticBundle) => boolean | Promise<boolean>;
  /** Optional slower oracle verification run once on the final minimized bundle. */
  verifyFinal?: (candidate: SemanticBundle) => boolean | Promise<boolean>;
  /** Maximum full-pass iterations (default: 4). */
  maxPasses?: number;
};

/** Count total rules across helpers, allows, and denies. */
export function countRules(bundle: SemanticBundle): number {
  return bundle.rules.helpers.length + bundle.rules.allows.length + bundle.rules.denies.length;
}

/** Count ground facts (Level 1) or physical table rows (Level 2) plus context facts. */
export function countDataItems(bundle: SemanticBundle): number {
  const base =
    bundle.level === "deductive"
      ? bundle.groundFacts.length
      : bundle.physicalTables.reduce((sum, table) => sum + table.rows.length, 0);
  const context = bundle.requests.reduce((sum, req) => sum + req.contextFacts.length, 0);
  return base + context;
}

/**
 * Delta-debugging shrinker for SemanticBundle counterexamples.
 * Mutates only valid SemanticBundle instances and re-renders `.vd` on the final minimized bundle.
 */
export async function shrinkBundle(
  bundle: SemanticBundle,
  options: ShrinkOptions,
): Promise<ShrinkResult> {
  const initialRules = countRules(bundle);
  const initialDataItems = countDataItems(bundle);
  const initialRequests = bundle.requests.length;
  const maxPasses = options.maxPasses ?? 4;
  let attempts = 0;

  let current = structuredClone(bundle);

  const prepareCandidate = (candidate: SemanticBundle): SemanticBundle | null => {
    const normalized = pruneUnmappedUnusedFacts(candidate);
    if (hasUnmappedReferencedFact(normalized)) return null;
    try {
      validateSemanticBundle(normalized);
    } catch {
      return null;
    }
    return { ...normalized, renderedPolicyVd: renderPolicyVd(normalized) };
  };

  const testCandidate = async (candidate: SemanticBundle): Promise<boolean> => {
    const updated = prepareCandidate(candidate);
    if (!updated) return false;
    attempts++;
    return await options.isFailing(updated);
  };

  for (let pass = 0; pass < maxPasses; pass++) {
    const beforeFingerprint = sizeFingerprint(current);

    if (current.dataInvariants) {
      const renumber = (items: NonNullable<SemanticBundle["dataInvariants"]>) =>
        items.map((inv, i) => (inv.label ? inv : { ...inv, id: "#assume_" + (i + 1) }));
      const dataInvariants = await ddmin(current.dataInvariants, 0, async (items) =>
        testCandidate({ ...current, dataInvariants: renumber(items) }),
      );
      current = { ...current, dataInvariants: renumber(dataInvariants) };
    }
    // 1. Isolate failing request(s)
    const shrunkRequests = await ddmin(current.requests, 1, async (requests) =>
      testCandidate({ ...current, requests }),
    );
    current = { ...current, requests: shrunkRequests };

    // 2. Isolate failing operation(s) and shrink candidate domains
    for (let r = 0; r < current.requests.length; r++) {
      const req = current.requests[r]!;
      const minOps = current.requests.length === 1 ? 1 : 0;
      const shrunkOps = await ddmin(req.operations, minOps, async (operations) => {
        const nextRequests = current.requests.map((item, idx) =>
          idx === r ? { ...item, operations } : item,
        );
        return testCandidate({ ...current, requests: nextRequests });
      });
      current = {
        ...current,
        requests: current.requests.map((item, idx) =>
          idx === r ? { ...item, operations: shrunkOps } : item,
        ),
      };

      for (let o = 0; o < current.requests[r]!.operations.length; o++) {
        const op = current.requests[r]!.operations[o]!;
        if (op.kind === "filter" && op.candidates.length > 1) {
          const shrunkCandidates = await ddmin(op.candidates, 1, async (candidates) => {
            const nextOp = { ...op, candidates };
            return testCandidate(replaceOperation(current, r, o, nextOp));
          });
          current = replaceOperation(current, r, o, { ...op, candidates: shrunkCandidates });
        } else if (
          ((op.kind === "sql.exists" && !op.pairs) || op.kind === "sql.enumerate") &&
          op.candidateDomain.length > 1
        ) {
          const shrunkDomain = await ddmin(op.candidateDomain, 1, async (candidateDomain) => {
            const nextOp = { ...op, candidateDomain };
            return testCandidate(replaceOperation(current, r, o, nextOp));
          });
          current = replaceOperation(current, r, o, { ...op, candidateDomain: shrunkDomain });
        }
      }
    }

    // 3. Prune rules (helpers first so simpler direct allow/deny derivations win)
    const shrunkHelpers = await ddmin(current.rules.helpers, 0, async (helpers) =>
      testCandidate({ ...current, rules: { ...current.rules, helpers } }),
    );
    current = { ...current, rules: { ...current.rules, helpers: shrunkHelpers } };

    const shrunkDenies = await ddmin(current.rules.denies, 0, async (denies) =>
      testCandidate({ ...current, rules: { ...current.rules, denies } }),
    );
    current = { ...current, rules: { ...current.rules, denies: shrunkDenies } };

    const shrunkAllows = await ddmin(current.rules.allows, 0, async (allows) =>
      testCandidate({ ...current, rules: { ...current.rules, allows } }),
    );
    current = { ...current, rules: { ...current.rules, allows: shrunkAllows } };

    // Simplify bodies of remaining rules (prune disjunction branches and conjunction literals)
    for (const group of ["allows", "denies", "helpers"] as const) {
      for (let i = 0; i < current.rules[group].length; i++) {
        const rule = current.rules[group][i]!;
        const simplified = await simplifyRuleBody(rule, async (nextRule) => {
          const nextGroup = current.rules[group].map((item, idx) => (idx === i ? nextRule : item));
          return testCandidate({
            ...current,
            rules: { ...current.rules, [group]: nextGroup },
          });
        });
        if (simplified !== rule) {
          current = {
            ...current,
            rules: {
              ...current.rules,
              [group]: current.rules[group].map((item, idx) => (idx === i ? simplified : item)),
            },
          };
        }
      }
    }

    // 4. Prune facts / table mappings / physical rows / context facts
    if (current.level === "deductive") {
      const shrunkFacts = await ddmin(current.groundFacts, 0, async (groundFacts) =>
        testCandidate({ ...current, groundFacts }),
      );
      current = { ...current, groundFacts: shrunkFacts };
    } else {
      const shrunkMappings = await ddmin(current.declarations.tables, 0, async (tables) =>
        testCandidate({
          ...current,
          declarations: { ...current.declarations, tables },
        }),
      );
      current = pruneUnmappedUnusedFacts({
        ...current,
        declarations: { ...current.declarations, tables: shrunkMappings },
      });

      for (let m = 0; m < current.declarations.tables.length; m++) {
        const mapping = current.declarations.tables[m]!;
        if (!mapping.where) continue;
        const simplifiedWhere = await simplifyWhere(mapping.where, async (where) => {
          const nextTables = current.declarations.tables.map((item, idx) =>
            idx === m ? { ...item, where } : item,
          );
          return testCandidate({
            ...current,
            declarations: { ...current.declarations, tables: nextTables },
          });
        });
        if (simplifiedWhere !== mapping.where) {
          current = {
            ...current,
            declarations: {
              ...current.declarations,
              tables: current.declarations.tables.map((item, idx) =>
                idx === m ? { ...item, where: simplifiedWhere } : item,
              ),
            },
          };
        }
      }

      for (let t = 0; t < current.physicalTables.length; t++) {
        const table = current.physicalTables[t]!;
        const shrunkRows = await ddmin(table.rows, 0, async (rows) => {
          const nextPhysical = current.physicalTables.map((item, idx) =>
            idx === t ? { ...item, rows } : item,
          );
          return testCandidate({ ...current, physicalTables: nextPhysical });
        });
        current = {
          ...current,
          physicalTables: current.physicalTables.map((item, idx) =>
            idx === t ? { ...item, rows: shrunkRows } : item,
          ),
        };
      }
    }

    for (let r = 0; r < current.requests.length; r++) {
      const req = current.requests[r]!;
      const shrunkContext = await ddmin(req.contextFacts, 0, async (contextFacts) => {
        const nextRequests = current.requests.map((item, idx) =>
          idx === r ? { ...item, contextFacts } : item,
        );
        return testCandidate({ ...current, requests: nextRequests });
      });
      current = {
        ...current,
        requests: current.requests.map((item, idx) =>
          idx === r ? { ...item, contextFacts: shrunkContext } : item,
        ),
      };
    }

    if (sizeFingerprint(current) === beforeFingerprint) break;
  }

  // 5. Prune unused declarations and re-render .vd cleanly
  const cleaned = pruneUnusedDeclarations(current);
  if (await testCandidate(cleaned)) {
    current = cleaned;
  }
  current = pruneUnmappedUnusedFacts(current);
  current = { ...current, renderedPolicyVd: renderPolicyVd(current) };

  const verified = options.verifyFinal ? await options.verifyFinal(current) : true;

  return {
    bundle: current,
    stats: {
      initialRules,
      finalRules: countRules(current),
      initialDataItems,
      finalDataItems: countDataItems(current),
      initialRequests,
      finalRequests: current.requests.length,
      attempts,
      verified,
    },
  };
}

function sizeFingerprint(bundle: SemanticBundle): string {
  const ops = bundle.requests.reduce((sum, req) => sum + req.operations.length, 0);
  const candidates = bundle.requests.reduce(
    (sum, req) =>
      sum +
      req.operations.reduce((opSum, op) => {
        if (op.kind === "filter") return opSum + op.candidates.length;
        if (op.kind === "sql.exists" || op.kind === "sql.enumerate")
          return opSum + op.candidateDomain.length;
        return opSum;
      }, 0),
    0,
  );
  return JSON.stringify([
    bundle.requests.length,
    bundle.dataInvariants?.length,
    ops,
    candidates,
    countRules(bundle),
    bundle.declarations.tables.length,
    countDataItems(bundle),
  ]);
}

function replaceOperation(
  bundle: SemanticBundle,
  reqIdx: number,
  opIdx: number,
  nextOp: SemanticBundle["requests"][number]["operations"][number],
): SemanticBundle {
  return {
    ...bundle,
    requests: bundle.requests.map((req, r) =>
      r === reqIdx
        ? { ...req, operations: req.operations.map((op, o) => (o === opIdx ? nextOp : op)) }
        : req,
    ),
  };
}

async function simplifyRuleBody(
  rule: RuleAst,
  test: (candidate: RuleAst) => Promise<boolean>,
): Promise<RuleAst> {
  if (!rule.body) return rule;
  let current = rule;
  const body = current.body!;

  if (body.kind === "or" && body.items.length > 1) {
    const shrunk = await ddmin(body.items, 1, async (items) => {
      const nextBody: ConditionAst = items.length === 1 ? items[0]! : { kind: "or", items };
      return test({ ...current, body: nextBody });
    });
    current = {
      ...current,
      body: shrunk.length === 1 ? shrunk[0]! : { kind: "or", items: shrunk },
    };
  }

  if (current.body?.kind === "and" && current.body.items.length > 1) {
    const items = current.body.items;
    const shrunk = await ddmin(items, 1, async (nextItems) => {
      const nextBody: ConditionAst =
        nextItems.length === 1 ? nextItems[0]! : { kind: "and", items: nextItems };
      return test({ ...current, body: nextBody });
    });
    current = {
      ...current,
      body: shrunk.length === 1 ? shrunk[0]! : { kind: "and", items: shrunk },
    };
  }

  return current;
}

async function simplifyWhere(
  where: WhereAst,
  test: (candidate: WhereAst | undefined) => Promise<boolean>,
): Promise<WhereAst | undefined> {
  if (await test(undefined)) return undefined;
  if (where.kind === "and" || where.kind === "or") {
    const shrunk = await ddmin(where.items, 1, async (items) => {
      const nextWhere: WhereAst = items.length === 1 ? items[0]! : { kind: where.kind, items };
      return test(nextWhere);
    });
    return shrunk.length === 1 ? shrunk[0]! : { kind: where.kind, items: shrunk };
  }
  return where;
}

function collectRuleRefs(
  condition: ConditionAst | undefined,
  predicates: Set<string>,
  globals: Set<string>,
): void {
  if (!condition) return;
  switch (condition.kind) {
    case "atom":
    case "not":
      predicates.add(condition.predicate);
      for (const term of condition.terms) {
        if (term.kind === "global") globals.add(term.name);
      }
      break;
    case "cmp":
      if (condition.left.kind === "global") globals.add(condition.left.name);
      if (condition.right.kind === "global") globals.add(condition.right.name);
      break;
    case "and":
    case "or":
      for (const item of condition.items) collectRuleRefs(item, predicates, globals);
      break;
  }
}

function collectReferencedPredicates(bundle: SemanticBundle): Set<string> {
  const referenced = new Set<string>();
  for (const inv of bundle.dataInvariants ?? [])
    collectRuleRefs(
      { kind: "and", items: [...inv.conclusion, ...(inv.premise ? [inv.premise] : [])] },
      referenced,
      new Set(),
    );
  const dummyGlobals = new Set<string>();
  for (const rule of [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies]) {
    referenced.add(rule.head.predicate);
    collectRuleRefs(rule.body, referenced, dummyGlobals);
  }
  for (const fact of bundle.groundFacts) referenced.add(fact.predicate);
  for (const req of bundle.requests) {
    for (const fact of req.contextFacts) referenced.add(fact.predicate);
    for (const op of req.operations) {
      if (op.kind === "query" || op.kind === "prove") referenced.add(op.predicate);
    }
  }
  return referenced;
}

/**
 * In physical-sql mode, reject bundles that reference a non-context fact predicate
 * whose last @table mapping was dropped.
 */
function hasUnmappedReferencedFact(bundle: SemanticBundle): boolean {
  if (bundle.level !== "physical-sql") return false;
  const mappedPreds = new Set(bundle.declarations.tables.map((t) => t.predicate));
  const referenced = collectReferencedPredicates(bundle);
  return bundle.declarations.predicates.some(
    (p) =>
      p.kind === "fact" && !p.acceptContext && !mappedPreds.has(p.name) && referenced.has(p.name),
  );
}

/**
 * Drop unreferenced, unmapped non-context fact predicates in physical-sql mode so
 * renderedPolicyVd never emits a bare unmapped `declare` under `@database(...)`.
 */
function pruneUnmappedUnusedFacts(bundle: SemanticBundle): SemanticBundle {
  if (bundle.level !== "physical-sql") return bundle;
  const mappedPreds = new Set(bundle.declarations.tables.map((t) => t.predicate));
  const referenced = collectReferencedPredicates(bundle);
  const nextPreds = bundle.declarations.predicates.filter(
    (p) =>
      p.kind !== "fact" || p.acceptContext || mappedPreds.has(p.name) || referenced.has(p.name),
  );
  if (nextPreds.length === bundle.declarations.predicates.length) return bundle;
  return {
    ...bundle,
    declarations: { ...bundle.declarations, predicates: nextPreds },
  };
}

function pruneUnusedDeclarations(bundle: SemanticBundle): SemanticBundle {
  const usedPreds = collectReferencedPredicates(bundle);
  const usedGlobals = new Set<string>();
  const usedTables = new Set<string>(bundle.declarations.tables.map((t) => t.tableName));

  for (const rule of [...bundle.rules.helpers, ...bundle.rules.allows, ...bundle.rules.denies]) {
    usedPreds.add(rule.head.predicate);
    for (const term of rule.head.terms) {
      if (term.kind === "global") usedGlobals.add(term.name);
    }
    collectRuleRefs(rule.body, usedPreds, usedGlobals);
  }
  for (const mapping of bundle.declarations.tables) usedPreds.add(mapping.predicate);
  for (const fact of bundle.groundFacts) usedPreds.add(fact.predicate);
  for (const req of bundle.requests) {
    for (const fact of req.contextFacts) usedPreds.add(fact.predicate);
    for (const op of req.operations) {
      if (op.kind === "query" || op.kind === "prove") usedPreds.add(op.predicate);
    }
  }

  const nextGlobals = bundle.declarations.globals.filter((g) => usedGlobals.has(g.name));
  const nextRequests = bundle.requests.map((req) => {
    const runtimeBindings: SemanticBundle["requests"][number]["runtimeBindings"] = {};
    for (const g of nextGlobals) {
      runtimeBindings[g.name] = req.runtimeBindings[g.name]!;
    }
    return { ...req, runtimeBindings };
  });

  return {
    ...bundle,
    declarations: {
      ...bundle.declarations,
      predicates: bundle.declarations.predicates.filter((p) => usedPreds.has(p.name)),
      globals: nextGlobals,
    },
    physicalTables: bundle.physicalTables.filter((t) => usedTables.has(t.tableName)),
    requests: nextRequests,
  };
}

/**
 * Zeller's delta-debugging (ddmin) over an array, keeping at least `minLength` items.
 */
export async function ddmin<T>(
  items: readonly T[],
  minLength: number,
  test: (subset: T[]) => Promise<boolean>,
): Promise<T[]> {
  let current = [...items];
  if (current.length <= minLength) return current;

  if (minLength === 0 && (await test([]))) {
    return [];
  }

  let granularity = 2;
  while (current.length > minLength) {
    const chunkSize = Math.ceil(current.length / granularity);
    let reduced = false;

    // Try keeping a single chunk first (logarithmic jumps on large arrays)
    if (granularity <= current.length) {
      for (let start = 0; start < current.length; start += chunkSize) {
        const subset = current.slice(start, start + chunkSize);
        if (subset.length < minLength || subset.length === current.length) continue;
        if (await test(subset)) {
          current = subset;
          granularity = 2;
          reduced = true;
          break;
        }
      }
      if (reduced) continue;
    }

    // Try removing a single chunk (complement)
    for (let start = 0; start < current.length; start += chunkSize) {
      const complement = [...current.slice(0, start), ...current.slice(start + chunkSize)];
      if (complement.length < minLength || complement.length === current.length) continue;
      if (await test(complement)) {
        current = complement;
        granularity = Math.max(granularity - 1, 2);
        reduced = true;
        break;
      }
    }

    if (!reduced) {
      if (granularity >= current.length) break;
      granularity = Math.min(current.length, granularity * 2);
    }
  }

  return current;
}

import { BloodOracle } from "./blood-oracle.js";
import { compareSql } from "./sql-oracle.js";
import { readFileSync } from "node:fs";
import { compareCampaignResults, isOptionalSkip } from "./level1.js";
import { evaluateBundle } from "@useverdict/oracle";
import type { SemanticBundle } from "@useverdict/oracle";
import { analyzeSql, diffShapeVectors } from "./shape.js";
import type { Dialect, ShapeVector } from "./shape.js";
import { validateTelemetry } from "./worker.js";
import type { TargetWorkerResponse } from "./worker.js";

export type BaselineEntry = {
  target: string;
  suite: string;
  seed_or_scenario: string;
  check_id: string;
  message?: string;
};
export type TargetManifest = {
  target: string;
  dialect: Dialect;
  requireTelemetry?: boolean;
  skipped: number;
  minVerifiedInlineOperations?: number;
  capabilities?: Record<string, "active" | "deferred">;
  skipCodes?: string[];
  skipMessages?: string[];
  skipReasons?: string[];
};
export type GateOptions = {
  sqlOracle?: "blood" | "blood-strict";
  sqlOracleWasm?: string;
  sqlOracleRelease?: string;
  qualityGates?: boolean;
  maxUnionBranches?: number;
  maxRepeatedTableRefs?: number;
  maxSqlBytes?: number;
  maxSubqueryDepth?: number;
  baseline?: string;
  replayBaseline?: boolean;
  manifest?: string;
  requireTelemetry?: boolean;
};

export function readBaseline(path?: string): BaselineEntry[] {
  const entries: BaselineEntry[] = path ? JSON.parse(readFileSync(path, "utf8")) : [];
  if (!Array.isArray(entries)) throw new Error("Invalid baseline");
  const keys = new Set<string>();
  for (const e of entries) {
    if (
      !e ||
      (e.message !== undefined &&
        (typeof e.message !== "string" ||
          !e.message.trim() ||
          !e.check_id?.startsWith("error/"))) ||
      ![e.target, e.suite, e.seed_or_scenario, e.check_id].every(
        (v) => typeof v === "string" && v.trim(),
      )
    )
      throw new Error("Invalid baseline entry");
    const key = JSON.stringify([e.target, e.suite, e.seed_or_scenario, e.check_id]);
    if (keys.has(key)) throw new Error("Duplicate baseline entry");
    keys.add(key);
  }
  return entries;
}

export function replaySeeds(
  entries: BaselineEntry[],
  suite: string,
  targets: string[],
  seeds: string[],
  aot: boolean,
) {
  const selected = new Set(seeds);
  for (const e of entries)
    if (
      e.suite === suite &&
      targets.includes(e.target) &&
      /-aot-\d+$/.test(e.seed_or_scenario) === aot
    )
      selected.add(e.seed_or_scenario);
  return [...selected];
}

export class Gates {
  private readonly oracle?: BloodOracle;
  readonly entries: BaselineEntry[];
  readonly issues: string[] = [];
  readonly vectors: Record<string, Record<string, ShapeVector>> = Object.create(null);
  readonly skipped: Record<string, number> = Object.create(null);
  private readonly verifiedInline = new Map<string, number>();
  private readonly manifests = new Map<string, TargetManifest>();
  private readonly evaluated = new Map<string, Map<string, boolean>>();
  private readonly observed = new Set<BaselineEntry>();
  private readonly comparisons = new Map<string, { target: string; vector: ShapeVector }>();
  readonly differences: unknown[] = [];
  constructor(
    readonly suite: string,
    readonly dialect: Dialect,
    readonly names: string[],
    private readonly options: GateOptions,
    allTargets = false,
  ) {
    if (options.sqlOracle && suite !== "level1")
      this.oracle = new BloodOracle(dialect, options.sqlOracleWasm, options.sqlOracleRelease);
    const entries = readBaseline(options.baseline).filter(
      (e) =>
        e.suite === suite &&
        !(options.sqlOracle === "blood" && e.check_id.endsWith("/sql-oracle/normalized-cst")),
    );
    for (const limit of [
      options.maxUnionBranches,
      options.maxRepeatedTableRefs,
      options.maxSqlBytes,
      options.maxSubqueryDepth,
    ])
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))
        throw new Error("Invalid quality limit");
    this.entries = entries.filter((e) => names.includes(e.target));
    const targets: TargetManifest[] = options.manifest
      ? JSON.parse(readFileSync(options.manifest, "utf8")).targets
      : [];
    if (!Array.isArray(targets)) throw new Error("Invalid manifest");
    for (const m of targets) {
      if (
        !m.target ||
        !["pg", "sqlite"].includes(m.dialect) ||
        !Number.isSafeInteger(m.minVerifiedInlineOperations ?? 0) ||
        (m.minVerifiedInlineOperations ?? 0) < 0 ||
        !Number.isSafeInteger(m.skipped) ||
        m.skipped < 0 ||
        typeof (m.requireTelemetry ?? false) !== "boolean" ||
        !Array.isArray(m.skipMessages ?? []) ||
        m.skipMessages?.some((c) => typeof c !== "string" || !c.trim()) ||
        !Array.isArray(m.skipCodes ?? []) ||
        !Array.isArray(m.skipReasons ?? []) ||
        m.skipReasons?.some((c) => typeof c !== "string" || !c.trim()) ||
        m.skipCodes?.some((c) => typeof c !== "string" || !c.trim()) ||
        Object.entries(m.capabilities ?? {}).some(
          ([k, v]) =>
            !["inline-sql", "aot-specialized", "aot-shared"].includes(k) ||
            !["active", "deferred"].includes(v),
        )
      )
        throw new Error("Invalid target manifest");
      if (m.dialect !== dialect) continue;
      if (this.manifests.has(m.target)) throw new Error("Duplicate target manifest");
      this.manifests.set(m.target, m);
    }
    // A caller or a complete manifest can establish the target inventory.
    if (
      allTargets ||
      (options.manifest && [...this.manifests.keys()].every((name) => names.includes(name)))
    ) {
      for (const entry of entries)
        if (!names.includes(entry.target))
          throw new Error("Unknown baseline target " + entry.target);
    }
    for (const name of names) {
      if (options.manifest && !this.manifests.has(name))
        throw new Error("Missing manifest for " + name);
      this.skipped[name] = 0;
    }
  }

  evaluate(
    target: string,
    bundle: SemanticBundle,
    response: TargetWorkerResponse,
    expected = evaluateBundle(bundle),
  ) {
    const manifest = this.manifests.get(target);
    const required = this.options.requireTelemetry || manifest?.requireTelemetry;

    const tables = this.oracle && bundle.physicalTables.map((t) => t.tableName);
    const seed = bundle.seed;
    const outcomes = this.evaluated.get(target) ?? new Map<string, boolean>();
    if (outcomes.has(seed)) throw new Error("Duplicate evaluation " + target + " " + seed);
    this.evaluated.set(target, outcomes);
    const before = this.issues.length;
    const check = (id: string, failed: boolean, detail = "") => {
      const entry = this.entries.find(
        (e) => e.target === target && e.seed_or_scenario === seed && e.check_id === id,
      );
      if (entry) this.observed.add(entry);
      if (
        failed !== !!entry ||
        (entry?.message !== undefined && entry.message !== detail.split("\n", 1)[0])
      )
        this.issues.push(
          [target, seed, id, failed ? detail || "failed" : "stale baseline"].join(" "),
        );
    };
    if (!response.ok) {
      if (
        manifest?.skipCodes?.includes(response.error.code) &&
        (!manifest.skipMessages || manifest.skipMessages.includes(response.error.message)) &&
        response.error.code !== "INVALID_TELEMETRY"
      ) {
        this.skipped[target]++;
        outcomes.set(seed, true);
        return "skipped";
      }
      check(
        response.error.code === "INVALID_TELEMETRY" ? "telemetry" : "error/" + response.error.code,
        true,
        response.error.message,
      );
      return this.issues.length === before ? "baselined" : "failed";
    }
    outcomes.set(seed, false);
    const result = response.requests;
    const malformed =
      result.length !== expected.length ||
      result.some(
        (r, i) =>
          r.id !== expected[i].id ||
          r.operations.length !== expected[i].operations.length ||
          r.operations.some((o, j) => o.id !== expected[i].operations[j].id),
      );
    check("semantic", malformed);
    if (malformed) return "failed";
    check("telemetry", false);
    const compile =
      bundle.level === "physical-sql" &&
      bundle.capabilities.includes(this.dialect === "pg" ? "core-mapped-pg" : "core-mapped-sqlite")
        ? this.oracle?.forBundle(bundle)
        : undefined;
    let skipped = false;
    for (const [r, request] of result.entries()) {
      for (const [o, output] of request.operations.entries()) {
        const input = bundle.requests[r];
        const op = input.operations[o];
        const id = request.id + "/" + output.id + "/";
        if (output.result.kind === "unsupported") {
          const reason = output.result.reason;
          const sqlSkip =
            op.kind.startsWith("sql.") &&
            typeof reason === "string" &&
            reason.trim() &&
            (reason !== "mixed-storage-authorized-ids" || op.kind === "sql.enumerate") &&
            (manifest?.capabilities?.["inline-sql"] === "deferred" ||
              manifest?.skipReasons?.includes(reason));
          if (!isOptionalSkip(op, reason) && !sqlSkip)
            check(id + "unsupported", true, output.result.reason);
          else skipped = true;
          continue;
        }
        check(id + "unsupported", false);
        const mismatch = compareCampaignResults(
          { ...bundle, requests: [{ ...input, operations: [op] }] },
          [{ id: request.id, operations: [expected[r].operations[o]] }],
          target,
          [{ id: request.id, operations: [output] }],
        );
        check(id + "semantic", !!mismatch, mismatch ?? "");

        try {
          validateTelemetry([{ id: request.id, operations: [output] }], !!required);
          check(id + "telemetry", false);
        } catch (error) {
          check(id + "telemetry", true, String(error));
          continue;
        }
        if (!output.telemetry?.sql.length) {
          if (!mismatch && !output.telemetry && op.kind.startsWith("sql."))
            this.verifiedInline.set(target, (this.verifiedInline.get(target) ?? 0) + 1);
          continue;
        }
        if (compile && op.kind !== "filter" && op.kind !== "prove") {
          const prefix = id + "sql-oracle/";
          try {
            const plan = compile(input, op);
            const { planShape, normalizedCst } = compareSql(
              plan.sql,
              output.telemetry.sql.join(";\n"),
              this.dialect,
              op.kind === "sql.exists",
              {
                tables,
                compareCst: this.options.sqlOracle === "blood-strict",
                enumerate: op.kind === "sql.enumerate",
                ...(op.kind === "sql.exists"
                  ? {
                      actorColumn: op.actorColumn,
                      resourceColumn: op.resourceColumn,
                      candidateTypes: op.pairs
                        ? undefined
                        : new Set(
                            op.candidateDomain.map((v) =>
                              v.kind === "identity" ? v.entityType : v.kind,
                            ),
                          ).size,
                    }
                  : {}),
              },
            );
            check(prefix + "plan-shape", !!planShape, planShape);
            if (this.options.sqlOracle === "blood-strict")
              check(prefix + "normalized-cst", !!normalizedCst, normalizedCst);
          } catch (error) {
            check(prefix + "plan-shape", true, String(error));
          }
        }
        try {
          const { vector, failures } = analyzeSql(
            bundle,
            input,
            op,
            output.telemetry,
            this.dialect,
          );
          check(id + "parse", false);
          if (this.options.qualityGates) {
            const limits = [
              ["leaf-fences", vector.leafFences, 0],
              ["wrapper-selects", vector.wrapperSelects, 0],
              ["non-recursive-laterals", vector.nonRecursiveLaterals, 0],
              ["redundant-predicates", vector.redundantPredicates, 0],
              ["exists-alias", vector.unprunedExistsAliases, 0],
              ["boolean-wrappers", vector.unprunedBooleanWrappers, 0],
              [
                "escape-strings",
                vector.unnecessaryEscapeStrings,
                this.dialect === "pg" ? 0 : undefined,
              ],
              ["max-subquery-depth", vector.maxSubqueryDepth, this.options.maxSubqueryDepth],
              ["max-union-branches", vector.unionBranchCount, this.options.maxUnionBranches],
              ["repeated-table-refs", vector.repeatedTableRefs, this.options.maxRepeatedTableRefs],
              ["sql-bytes", vector.sqlBytes, this.options.maxSqlBytes],
            ] as const;
            for (const [key, value, limit] of limits)
              if (limit !== undefined) check(id + key, value > limit, value + " > " + limit);
          }
          for (const key of ["native", "recursion", "identity", "cte", "binds", "explain"]) {
            if (key !== "explain" || output.telemetry.explain !== undefined)
              check(id + key, failures.includes(key));
          }
          if (!mismatch && !failures.length && op.kind.startsWith("sql."))
            this.verifiedInline.set(target, (this.verifiedInline.get(target) ?? 0) + 1);
          const key = seed + "/" + id;
          (this.vectors[target] ??= Object.create(null))[key] = vector;
          const previous = this.comparisons.get(key);
          if (previous) {
            const changes = diffShapeVectors(previous.vector, vector);
            if (changes.length)
              this.differences.push({ reference: previous.target, target, key, changes });
          } else this.comparisons.set(key, { target, vector });
        } catch (error) {
          check(id + "parse", true, String(error));
        }
      }
    }
    if (skipped) this.skipped[target]++;
    outcomes.set(seed, skipped);
    return this.issues.length > before ? "failed" : skipped ? "partial" : "passed";
  }
  finish() {
    this.oracle?.close();
    for (const target of this.names) {
      const floor = this.manifests.get(target)?.minVerifiedInlineOperations ?? 0;
      const count = this.verifiedInline.get(target) ?? 0;
      if (count < floor)
        this.issues.push(target + " minVerifiedInlineOperations " + count + " < " + floor);
    }
    // Evaluate skip budgets in stable seed order, independent of worker completion order.
    for (const [target, outcomes] of this.evaluated) {
      let count = 0;
      const limit = this.manifests.get(target)?.skipped ?? 0;
      for (const seed of [...outcomes.keys()].sort()) {
        if (outcomes.get(seed)) count++;
        const entry = this.entries.find(
          (e) => e.target === target && e.seed_or_scenario === seed && e.check_id === "skip-budget",
        );
        if (entry) this.observed.add(entry);
        if ((outcomes.get(seed) && count > limit) !== !!entry)
          this.issues.push(
            target + " " + seed + " skip-budget " + (entry ? "stale baseline" : "failed"),
          );
      }
    }
    for (const e of this.entries)
      if (
        (this.options.replayBaseline || this.evaluated.get(e.target)?.has(e.seed_or_scenario)) &&
        !this.observed.has(e)
      )
        this.issues.push("Unevaluated baseline " + JSON.stringify(e));
    return {
      issues: this.issues,
      skipped: this.skipped,
      vectors: this.vectors,
      differences: this.differences,
      fatal: this.issues.length > 0,
    };
  }
}

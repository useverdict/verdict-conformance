export type CapabilityFlag =
  | "core-deductive"
  | "core-mapped-pg"
  | "core-mapped-sqlite"
  | "pg-stdsql"
  | "aot-specialized"
  | "aot-shared"
  | "sql-inline"
  | "correlated"
  | "timestamptz"
  | "int64-full";
export type GroundValue =
  | { kind: "identity"; entityType: string; id: string }
  | { kind: "string"; value: string }
  | { kind: "int"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "timestamptz"; epochMicros: string; iso: string };
export type RuleTerm =
  | { kind: "var"; name: string; typeName: string }
  | { kind: "wildcard"; typeName?: string }
  | { kind: "const"; value: GroundValue }
  | { kind: "global"; name: string; typeName: string };
export type ComparisonOp = "eq" | "neq" | "lt" | "lte" | "gt" | "gte";
export type ConditionAst =
  | { kind: "atom"; predicate: string; terms: RuleTerm[] }
  | { kind: "not"; predicate: string; terms: RuleTerm[] }
  | { kind: "cmp"; op: ComparisonOp; left: RuleTerm; right: RuleTerm }
  | { kind: "and"; items: ConditionAst[] }
  | { kind: "or"; items: ConditionAst[] };
export type RuleAst = {
  id: string;
  head: { predicate: string; terms: RuleTerm[] };
  body?: ConditionAst;
};
export type WhereAst =
  | { kind: "is_null"; column: string }
  | { kind: "is_not_null"; column: string }
  | { kind: "cmp"; column: string; op: ComparisonOp; value: GroundValue }
  | { kind: "and"; items: WhereAst[] }
  | { kind: "or"; items: WhereAst[] };
export type TableMappingDecl = {
  predicate: string;
  tableName: string;
  columns: { column: string; termType: string }[];
  where?: WhereAst;
};
export type GroundFact = { predicate: string; relation?: string; terms: GroundValue[] };
export type ProofAssumption = { id: string; label?: string; rule: string; rationale?: string };
export type DataInvariantAst = ProofAssumption & {
  negated: boolean;
  conclusion: ConditionAst[];
  premise?: ConditionAst;
};
export type ProofStep = GroundFact & { assumedBy?: string };
export type SemanticBundle = {
  dataInvariants?: DataInvariantAst[];
  profile?: "general" | "authorization";
  negation?: "fact_only" | "stratified";
  version: 1;
  seed: string;
  level: "deductive" | "physical-sql";
  capabilities: CapabilityFlag[];
  declarations: {
    entities: string[];
    predicates: {
      name: string;
      sourceName?: string;
      inputWildcards?: number[];
      argTypes: string[];
      kind: "fact" | "derived";
      acceptContext?: boolean;
    }[];
    globals: { name: string; typeName: string }[];
    tables: TableMappingDecl[];
  };
  rules: { helpers: RuleAst[]; allows: RuleAst[]; denies: RuleAst[] };
  renderedPolicyVd: string;
  groundFacts: GroundFact[];
  physicalTables: {
    tableName: string;
    columns: { name: string; sqlType: string; nullable: boolean }[];
    indexes?: { name: string; method: "btree"; columns: string[] }[];
    rows: Record<string, GroundValue | null>[];
  }[];
  requests: BundleRequest[];
};
export type BundleRequest = {
  id: string;
  runtimeBindings: Record<string, GroundValue>;
  contextFacts: GroundFact[];
  operations: BundleOperation[];
};
export type ProveOperation = GroundFact & { id: string; kind: "prove" };
export type ProofWitness = {
  kind: "proof";
  value: boolean;
  steps: ProofStep[];
  assumptions?: ProofAssumption[];
};
export type BundleOperation =
  | ProveOperation
  | { id: string; kind: "authorize"; actor: GroundValue; action: string; resource: GroundValue }
  | { id: string; kind: "enumerate"; actor: GroundValue; action: string; resourceType: string }
  | { id: string; kind: "filter"; actor: GroundValue; action: string; candidates: GroundValue[] }
  | {
      id: string;
      kind: "sql.exists";
      correlated: boolean;
      mode?: "correlated" | "semi-join";
      traversal?: "actor" | "resource";
      actorColumn?: string;
      resourceColumn?: string;
      pairs?: [GroundValue, GroundValue][];
      fragments?: [{ action: string }, { action: string }];
      actor: GroundValue;
      action: string;
      candidateDomain: GroundValue[];
    }
  | {
      id: string;
      kind: "sql.enumerate";
      actor: GroundValue;
      action: string;
      resourceType: string;
      candidateDomain: GroundValue[];
    }
  | {
      id: string;
      kind: "query";
      predicate: string;
      relation?: string;
      args: ({ bound: GroundValue } | { free: string; typeName?: string })[];
    };
export type OperationResult =
  | ProofWitness
  | { kind: "boolean"; value: boolean }
  | { kind: "values"; values: GroundValue[] }
  | { kind: "tuples"; tuples: GroundValue[][] };
export type RequestResult = { id: string; operations: { id: string; result: OperationResult }[] };
export type WorkerRequest = { id: string; bundle: SemanticBundle };
export type ScriptWorkerRequest = { id: string; scriptBundle: import("./script.js").ScriptBundle };
export type WorkerResponse =
  | { id: string; ok: true; requests: RequestResult[] }
  | { id: string; ok: false; error: { code: string; message: string } };

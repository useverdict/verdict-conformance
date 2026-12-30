import {
  compareGroundValues,
  evaluateBundle,
  formatUtcTimestamptz,
  projectTables,
} from "@useverdict/oracle";
import type {
  BundleOperation,
  BundleRequest,
  CapabilityFlag,
  ComparisonOp,
  ConditionAst,
  GroundFact,
  GroundValue,
  RuleAst,
  RuleTerm,
  SemanticBundle,
  TableMappingDecl,
  WhereAst,
} from "@useverdict/oracle";
import { Prng } from "./prng.js";
import { renderPolicyVd } from "./render-vd.js";

export type GeneratorOptions = {
  seed: string;
  level: "deductive" | "physical-sql";
  /** Allow stratified negation of lower-stratum derived predicates (default: false). */
  allowDerivedNegation?: boolean;
  /** Enable timestamp values and declarations (default: true). */
  allowTimestamptz?: boolean;
  /** Enable multiple mutually recursive predicates (default: true). */
  allowMutualRecursion?: boolean;
  storageProfile?: "uuid" | "bigint" | "text" | "mixed";
  extendedOperations?: boolean;
  includeProve?: boolean;
  /** Allow `@context` fact declarations (default: true for Level 1, ~50% per-seed draw for Level 2). */
  allowContext?: boolean;
  /** Target minimum rule/row counts for stress or shrinker fixtures. */
  sizeProfile?: "compact" | "large";
  /** Force the physical SQL dialect for Level 2 bundles (default: per-seed draw). */
  dialect?: "pg" | "sqlite";
  /**
   * Emit the SDK Level 2 profile: no logical `timestamptz` terms, full signed `int64`
   * globals/constants, single-predicate linear plus chained cross-SCC recursion
   * (matching the Level 1 campaign mode), and — on PostgreSQL seeds — physical
   * `"timestamptz:s"`/`"timestamptz:ms"` columns mapped onto logical `int`
   * predicates with epoch-millisecond/second `{ kind: "int" }` row cells and a
   * nullable `deleted_at timestamptz` filter column tested via `@where(deleted_at == null)`.
   */
  mappedTimestamptzInt?: boolean;
};

type PredicateInfo = {
  name: string;
  argTypes: string[];
  kind: "fact" | "derived";
  acceptContext?: boolean;
  stratum: number;
};

type DomainPool = {
  entities: string[];
  actorType: string;
  resourceType: string;
  auxEntityType?: string;
  actions: string[];
  valuesByType: Map<string, GroundValue[]>;
  useTimestamptz: boolean;
  useInt64Full: boolean;
  useSqliteDialect: boolean;
  useUuidIds: boolean;
  storageProfile?: GeneratorOptions["storageProfile"];
  scalarType: "int" | "string" | "timestamptz" | "bool";
  orderedScalarType: "int" | "string" | "timestamptz";
  /** SDK Level 2 mapped-timestamptz unit for `"timestamptz:s"`/`"timestamptz:ms"` columns. */
  mappedTimestamptzUnit?: "s" | "ms";
  /** Epoch `int` cell values within PostgreSQL 4-digit UTC year bounds for the mapped unit. */
  epochValues: GroundValue[];
};

const ADVERSARIAL_STRINGS = [
  "",
  "same",
  'q"uote',
  "back\\slash",
  'mix\\"both',
  "café",
  "日本語",
  "🚀",
  "\uE000",
  "\u{10000}",
  "a b",
];

const ADVERSARIAL_IDS = ["same", "a", "b", "c", "d", "u1", "id_2", 'x"y', "café"];

const CANONICAL_UUIDS = [
  "00000000-0000-0000-0000-000000000001",
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
  "44444444-4444-4444-8444-444444444444",
  "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
];

const INT64_EXTREMES = [
  "0",
  "-1",
  "1",
  "42",
  "-42",
  "9007199254740991",
  "-9007199254740991",
  "9007199254740992",
  "-9007199254740992",
  "9223372036854775807",
  "-9223372036854775808",
];

const SAFE_INTS = ["0", "-1", "1", "2", "10", "-10", "42"];

const TIMESTAMP_EPOCHS = [
  "-9223372036854775808",
  "-86400000000",
  "-1",
  "0",
  "1",
  "1700000000000000",
  "9223372036854775807",
];

/** Epoch seconds within PostgreSQL's 4-digit UTC year bounds (0001-01-01 through 9999-12-31). */
const TIMESTAMP_S_EPOCHS = [
  "-62135596800", // 0001-01-01T00:00:00Z lower 4-digit UTC year bound
  "-86400", // pre-1970 negative epoch (1969-12-31T00:00:00Z)
  "-1000", // pre-1970 negative epoch (1969-12-31T23:44:59Z... just before the epoch)
  "-1", // 1969-12-31T23:59:59Z
  "0", // 1970-01-01T00:00:00Z
  "1",
  "1700000000", // contemporary timestamp (2023-11-14T22:13:20Z)
  "253402300799", // 9999-12-31T23:59:59Z upper 4-digit UTC year bound
];

/** Epoch milliseconds within PostgreSQL's 4-digit UTC year bounds. */
const TIMESTAMP_MS_EPOCHS = [
  "-62135596800000",
  "-86400000", // pre-1970 negative epoch milliseconds (one day before the epoch)
  "-1000", // pre-1970 negative epoch milliseconds (one second before the epoch)
  "-1",
  "0",
  "1",
  "1700000000123", // contemporary timestamp milliseconds
  "253402300799999",
];

const ALL_OPS: ComparisonOp[] = ["eq", "neq", "lt", "lte", "gt", "gte"];
const EQ_OPS: ComparisonOp[] = ["eq", "neq"];
const ORDERED_OPS: ComparisonOp[] = ["lt", "lte", "gt", "gte"];

/**
 * Generate a type-safe, stratified, range-restricted SemanticBundle from a deterministic seed.
 */
export function generateBundle(options: GeneratorOptions): SemanticBundle {
  const rng = new Prng(`${options.level}:${options.seed}`);
  const large = options.sizeProfile === "large";
  const allowDerivedNegation = options.allowDerivedNegation ?? false;
  // SDK Level 2 profile: stay within the released SDK language surface so every
  // `verdict-go@0.3.0-alpha.10` and `@useverdict/*@0.3.0-alpha.0` target can execute
  // the bundle. Default (Triad) generation is unchanged.
  const sdkLevel2 = options.mappedTimestamptzInt === true;
  const allowMutualRecursion = sdkLevel2
    ? options.allowMutualRecursion === true
    : options.allowMutualRecursion !== false;

  const useTimestamptz = !sdkLevel2 && rng.bool(0.45) && options.allowTimestamptz !== false;
  const useInt64Full = sdkLevel2 || rng.bool(0.6);
  const useSqliteDialect =
    options.level === "physical-sql" &&
    (options.dialect ? options.dialect === "sqlite" : rng.bool(0.35));
  const profiles = new Prng(`profiles:${options.level}:${options.seed}`);
  const storageProfile =
    options.level === "physical-sql" && !useSqliteDialect
      ? (options.storageProfile ?? profiles.pick(["uuid", "bigint", "text", "mixed"] as const))
      : undefined;
  const useUuidIds = storageProfile
    ? storageProfile === "uuid" || storageProfile === "mixed"
    : !useSqliteDialect && rng.bool(0.45);
  const horn = !large && profiles.bool(0.3);
  // PostgreSQL-only: physical TIMESTAMPTZ columns mapped onto logical int predicates.
  // SQLite has no timestamptz storage and the TS SDKs reject mapped timestamptz columns.
  const sampledUnit =
    sdkLevel2 && !useSqliteDialect && rng.bool(0.55) ? (rng.bool(0.5) ? "s" : "ms") : undefined;

  const mappedTimestamptzUnit = storageProfile === "bigint" ? undefined : sampledUnit;
  const capabilities = buildCapabilities(
    rng,
    options.level,
    useTimestamptz,
    useInt64Full,
    useSqliteDialect,
  );
  const pool = buildDomainPool(
    rng,
    useTimestamptz,
    useInt64Full,
    useSqliteDialect,
    useUuidIds,
    large,
    mappedTimestamptzUnit,
  );
  pool.storageProfile = storageProfile;
  const globals = buildGlobals(rng, pool);
  const allowContext =
    options.allowContext ??
    (options.level === "physical-sql"
      ? new Prng(`context:${options.level}:${options.seed}`).bool(0.5)
      : true);
  const predicates = buildPredicates(rng, pool, large, allowContext);

  if (!predicates.some((p) => p.name === "parent"))
    predicates.push({
      name: "parent",
      argTypes: [pool.resourceType, pool.resourceType],
      kind: "fact",
      stratum: 0,
    });
  predicates.push(
    {
      name: "has_ancestor",
      argTypes: [pool.resourceType, pool.resourceType],
      kind: "derived",
      stratum: 1,
    },
    {
      name: "has_role",
      argTypes: [pool.actorType, "string", pool.resourceType],
      kind: "derived",
      stratum: 2,
    },
  );
  const ruleCounter = { value: 0 };
  const nextRuleId = (prefix: string) => `${prefix}${ruleCounter.value++}`;

  const helpers = horn
    ? []
    : buildHelperRules(rng, pool, predicates, globals, nextRuleId, {
        allowDerivedNegation,
        large,
        allowMutualRecursion,
      });
  const allows = horn
    ? []
    : buildAuthRules(
        rng,
        "allow",
        pool,
        predicates,
        globals,
        nextRuleId,
        allowDerivedNegation,
        large ? 6 : rng.int(2, 4),
      );
  const denies = horn
    ? []
    : buildAuthRules(
        rng,
        "deny",
        pool,
        predicates,
        globals,
        nextRuleId,
        allowDerivedNegation,
        large ? 4 : rng.int(1, 3),
      );

  const user = v("user", pool.actorType);
  const child = v("child", pool.resourceType);
  const parent = v("parentDoc", pool.resourceType);
  const root = v("root", pool.resourceType);
  const role = v("role", "string");
  const read = c({ kind: "string", value: "read" });
  const literalChain = (): ConditionAst => ({
    kind: "or",
    items: [
      read,
      ...profiles
        .sampleDistinct(
          pool.valuesByType
            .get("string")!
            .concat(
              ["admin", "editor", "viewer", "owner"].map((value) => ({
                kind: "string" as const,
                value,
              })),
            )
            .filter((value) => value.kind !== "string" || value.value !== "read"),
          profiles.int(1, 5),
        )
        .map(c),
    ].map((value) => cmp("eq", role, value)),
  });
  const lineage: RuleAst[] = [
    {
      id: nextRuleId("rh_"),
      head: { predicate: "has_ancestor", terms: [child, parent] },
      body: atom("parent", [child, parent]),
    },
    {
      id: nextRuleId("rh_"),
      head: { predicate: "has_ancestor", terms: [child, root] },
      body: andAll([atom("parent", [child, parent]), atom("has_ancestor", [parent, root])]),
    },
    {
      id: nextRuleId("rh_"),
      head: { predicate: "has_role", terms: [user, read, parent] },
      body: atom("direct", [user, parent]),
    },
    {
      id: nextRuleId("rh_"),
      head: { predicate: "has_role", terms: [user, role, child] },
      body: andAll([
        atom("has_ancestor", [child, parent]),
        atom("has_role", [user, role, parent]),
        ...(!horn && profiles.bool(0.5) ? [literalChain()] : []),
      ]),
    },
  ];
  if (horn) {
    for (const pred of predicates.filter(
      (p) => p.kind === "derived" && !p.name.startsWith("has_"),
    )) {
      const resource = pred.argTypes[1] === pool.resourceType;
      const terms = [user, resource ? child : v("other", pool.actorType)];
      helpers.push({
        id: nextRuleId("rh_"),
        head: { predicate: pred.name, terms },
        body: atom(resource ? "direct" : "edge", terms),
      });
    }
    if (profiles.bool(0.5))
      denies.push({
        id: nextRuleId("rd_"),
        head: { predicate: "deny", terms: [user, read, child] },
        body: atom("blocked", [user, child]),
      });
  }
  helpers.push(...lineage);
  allows.push({
    id: nextRuleId("ra_"),
    head: { predicate: "allow", terms: [user, read, child] },
    body: andAll([
      atom("has_role", [user, role, child]),
      atom("attr", [child, { kind: "wildcard" }]),
      ...(!horn ? [literalChain()] : []),
    ]),
  });

  let groundFacts: GroundFact[] = [];
  let tables: TableMappingDecl[] = [];
  let physicalTables: SemanticBundle["physicalTables"] = [];

  if (options.level === "deductive") {
    groundFacts = buildGroundFacts(rng, pool, predicates, large);
  } else {
    const physical = buildPhysicalData(rng, pool, predicates, large);
    tables = physical.tables;
    physicalTables = physical.physicalTables;
  }

  const requests = buildRequests(rng, pool, predicates, globals, large);

  const bundle: SemanticBundle = {
    version: 1,
    seed: options.seed,
    level: options.level,
    capabilities,
    declarations: {
      entities: pool.entities,
      predicates: predicates.map((p) => ({
        name: p.name,
        argTypes: p.argTypes,
        kind: p.kind,
        ...(p.acceptContext ? { acceptContext: true } : {}),
      })),
      globals,
      tables,
    },
    rules: { helpers, allows, denies },
    renderedPolicyVd: "",
    groundFacts,
    physicalTables,
    requests,
  };

  if (options.extendedOperations) addExtendedOperations(bundle, pool);
  if (options.includeProve) addProofGoals(bundle, pool);
  bundle.renderedPolicyVd = renderPolicyVd(bundle);
  return bundle;
}

function buildCapabilities(
  rng: Prng,
  level: "deductive" | "physical-sql",
  useTimestamptz: boolean,
  useInt64Full: boolean,
  useSqliteDialect: boolean,
): CapabilityFlag[] {
  const caps: CapabilityFlag[] = ["core-deductive"];
  if (level === "physical-sql") {
    if (useSqliteDialect) {
      caps.push("core-mapped-sqlite");
    } else {
      caps.push("core-mapped-pg");
      if (rng.bool(0.5)) caps.push("pg-stdsql");
    }
  }
  if (!useSqliteDialect) {
    if (rng.bool(0.4)) caps.push("aot-specialized");
    if (rng.bool(0.4)) caps.push("aot-shared");
    if (rng.bool(0.5)) caps.push("sql-inline");
    if (rng.bool(0.5)) caps.push("correlated");
  }
  if (useTimestamptz) caps.push("timestamptz");
  if (useInt64Full) caps.push("int64-full");
  return caps;
}

function buildDomainPool(
  rng: Prng,
  useTimestamptz: boolean,
  useInt64Full: boolean,
  useSqliteDialect: boolean,
  useUuidIds: boolean,
  large: boolean,
  mappedTimestamptzUnit?: "s" | "ms",
): DomainPool {
  const hasAux = rng.bool(0.65) || large;
  const auxEntityType = hasAux ? rng.pick(["Group", "Folder", "Team"]) : undefined;
  const actorType = "User";
  const resourceType = "Document";
  const entities = auxEntityType
    ? [actorType, resourceType, auxEntityType]
    : [actorType, resourceType];

  const idCount = large ? 4 : rng.int(3, 4);
  const rawIds = useUuidIds
    ? [CANONICAL_UUIDS[0]!, ...rng.sampleDistinct(CANONICAL_UUIDS.slice(1), idCount - 1)]
    : ["same", ...rng.sampleDistinct(ADVERSARIAL_IDS.slice(1), idCount - 1)];

  const actions = rng.bool(0.5) ? ["read", "write"] : ["read", "write", "delete"];
  const extraStrings = rng.sampleDistinct(
    ADVERSARIAL_STRINGS.filter((s) => !actions.includes(s)),
    rng.int(2, 3),
  );
  const stringLiterals = useUuidIds
    ? [
        ...actions,
        CANONICAL_UUIDS[0]!,
        ...extraStrings.slice(0, Math.max(1, extraStrings.length - 1)),
      ]
    : [...actions, ...extraStrings];
  const stringValues: GroundValue[] = [...new Set(stringLiterals)].map((value) => ({
    kind: "string",
    value,
  }));

  const intSource = useInt64Full ? INT64_EXTREMES : SAFE_INTS;
  const intCount = rng.int(3, 4);
  const intValues: GroundValue[] = rng.sampleDistinct(intSource, intCount).map((value) => ({
    kind: "int",
    value,
  }));

  // Epoch cells for mapped timestamptz columns: signed int64 seconds/milliseconds within
  // PostgreSQL's 4-digit UTC year bounds, spanning pre-1970 negative epochs, 0, contemporary
  // timestamps, and both year boundaries. int64 extremes stay in the general int pool for
  // globals/constants and never land in timestamptz columns (which would overflow DDL bounds).
  const epochValues: GroundValue[] = mappedTimestamptzUnit
    ? rng
        .shuffle(mappedTimestamptzUnit === "s" ? TIMESTAMP_S_EPOCHS : TIMESTAMP_MS_EPOCHS)
        .slice(0, 4)
        .map((value) => ({ kind: "int", value }))
    : [];

  const tsValues: GroundValue[] = rng
    .sampleDistinct(TIMESTAMP_EPOCHS, 3)
    .map((epochMicros, idx) => {
      const canonical = formatUtcTimestamptz(epochMicros);
      const iso =
        idx === 0 && epochMicros === "0" && rng.bool(0.5)
          ? "1970-01-01T01:00:00+01:00"
          : idx === 1 && rng.bool(0.4)
            ? "alias-iso"
            : canonical;
      return { kind: "timestamptz", epochMicros, iso };
    });

  const boolValues: GroundValue[] = [
    { kind: "bool", value: false },
    { kind: "bool", value: true },
  ];

  const valuesByType = new Map<string, GroundValue[]>([
    ["string", stringValues],
    ["int", intValues],
    ["bool", boolValues],
    ["timestamptz", tsValues],
  ]);

  for (const entityType of entities) {
    valuesByType.set(
      entityType,
      rawIds.map((id) => ({ kind: "identity", entityType, id })),
    );
  }

  const orderedChoices: ("int" | "string" | "timestamptz")[] = useTimestamptz
    ? ["int", "string", "timestamptz"]
    : ["int", "string"];
  // Mapped timestamptz columns carry logical int epochs: keep the ordered scalar int
  // so `attr` and its comparisons bind epoch cells against int globals/constants.
  const orderedScalarType = mappedTimestamptzUnit ? "int" : rng.pick(orderedChoices);
  const scalarType: "int" | "string" | "timestamptz" | "bool" = rng.bool(0.25)
    ? "bool"
    : orderedScalarType;

  return {
    entities,
    actorType,
    resourceType,
    auxEntityType,
    actions,
    valuesByType,
    useTimestamptz,
    useInt64Full,
    useSqliteDialect,
    useUuidIds,
    scalarType,
    orderedScalarType,
    ...(mappedTimestamptzUnit ? { mappedTimestamptzUnit } : {}),
    epochValues,
  };
}

function buildGlobals(rng: Prng, pool: DomainPool): SemanticBundle["declarations"]["globals"] {
  const count = rng.int(1, 3);
  const candidateTypes = [
    pool.actorType,
    pool.resourceType,
    pool.orderedScalarType,
    "string",
    "bool",
  ];
  const chosen = rng.sampleDistinct(candidateTypes, count);
  return chosen.map((typeName, index) => ({
    name: `g_${index}`,
    typeName,
  }));
}

function buildPredicates(
  rng: Prng,
  pool: DomainPool,
  large: boolean,
  allowContext: boolean,
): PredicateInfo[] {
  const preds: PredicateInfo[] = [
    // Primary graph relation for linear/mutual/cross-SCC recursion and self-joins.
    { name: "edge", argTypes: [pool.actorType, pool.actorType], kind: "fact", stratum: 0 },
    // Direct user -> document grant relation (context-eligible).
    {
      name: "direct",
      argTypes: [pool.actorType, pool.resourceType],
      kind: "fact",
      ...(allowContext ? { acceptContext: true } : {}),
      stratum: 0,
    },
    // Blocking relation for stratified negation and wildcard negation.
    {
      name: "blocked",
      argTypes: [pool.actorType, pool.resourceType],
      kind: "fact",
      acceptContext: rng.bool(0.5) && allowContext,
      stratum: 0,
    },
    // Scalar-carrying fact for comparisons (int64, timestamptz, string, bool).
    {
      name: "attr",
      argTypes: [pool.resourceType, pool.orderedScalarType],
      kind: "fact",
      stratum: 0,
    },
  ];

  if (pool.auxEntityType) {
    preds.push(
      { name: "member", argTypes: [pool.actorType, pool.auxEntityType], kind: "fact", stratum: 0 },
      { name: "owns", argTypes: [pool.auxEntityType, pool.resourceType], kind: "fact", stratum: 0 },
    );
  } else {
    preds.push({
      name: "parent",
      argTypes: [pool.resourceType, pool.resourceType],
      kind: "fact",
      stratum: 0,
    });
  }

  if (rng.bool(0.45) || large) {
    preds.push({
      name: "flag",
      argTypes: [pool.actorType, pool.scalarType],
      kind: "fact",
      stratum: 0,
    });
  }

  // Derived helpers split across strata 1 and 2 to guarantee stratification.
  preds.push(
    { name: "reach", argTypes: [pool.actorType, pool.actorType], kind: "derived", stratum: 1 },
    { name: "mut_a", argTypes: [pool.actorType, pool.actorType], kind: "derived", stratum: 1 },
    { name: "mut_b", argTypes: [pool.actorType, pool.actorType], kind: "derived", stratum: 1 },
    {
      name: "link",
      argTypes: [pool.actorType, pool.resourceType],
      kind: "derived",
      stratum: 2,
    },
    {
      name: "reach2",
      argTypes: [pool.actorType, pool.actorType],
      kind: "derived",
      stratum: 2,
    },
  );

  if (large) {
    preds.push(
      {
        name: "extra_a",
        argTypes: [pool.actorType, pool.resourceType],
        kind: "derived",
        stratum: 2,
      },
      {
        name: "extra_b",
        argTypes: [pool.actorType, pool.resourceType],
        kind: "derived",
        stratum: 2,
      },
    );
  }

  return preds;
}

function v(name: string, typeName: string): RuleTerm {
  return { kind: "var", name, typeName };
}

function c(value: GroundValue): RuleTerm {
  return { kind: "const", value };
}

function g(globalDecl: { name: string; typeName: string }): RuleTerm {
  return { kind: "global", name: globalDecl.name, typeName: globalDecl.typeName };
}

function atom(predicate: string, terms: RuleTerm[]): ConditionAst {
  return { kind: "atom", predicate, terms };
}

function notAtom(predicate: string, terms: RuleTerm[]): ConditionAst {
  return { kind: "not", predicate, terms };
}

function cmp(op: ComparisonOp, left: RuleTerm, right: RuleTerm): ConditionAst {
  return { kind: "cmp", op, left, right };
}

function andAll(items: ConditionAst[]): ConditionAst {
  return items.length === 1 ? items[0]! : { kind: "and", items };
}

function pickValue(rng: Prng, pool: DomainPool, typeName: string): GroundValue {
  return rng.pick(pool.valuesByType.get(typeName)!);
}

function buildHelperRules(
  rng: Prng,
  pool: DomainPool,
  predicates: PredicateInfo[],
  globals: SemanticBundle["declarations"]["globals"],
  nextRuleId: (prefix: string) => string,
  opts: { allowDerivedNegation: boolean; large: boolean; allowMutualRecursion: boolean },
): RuleAst[] {
  const rules: RuleAst[] = [];
  const u0 = v("u0", pool.actorType);
  const u1 = v("u1", pool.actorType);
  const u2 = v("u2", pool.actorType);
  const d0 = v("d0", pool.resourceType);
  const d1 = v("d1", pool.resourceType);
  const hasPred = (name: string) => predicates.some((p) => p.name === name);
  const globalOfType = (typeName: string) => globals.find((gl) => gl.typeName === typeName);

  // 1. Single-predicate linear recursion (reach)
  const sampledMode = rng.weighted([
    [35, "linear"],
    [35, "mutual"],
    [30, "both"],
  ]);
  const recursionMode = opts.allowMutualRecursion ? sampledMode : "linear";

  if (recursionMode === "linear" || recursionMode === "both") {
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "reach", terms: [u0, u1] },
      body: atom("edge", [u0, u1]),
    });
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "reach", terms: [u0, u2] },
      body: andAll([atom("reach", [u0, u1]), atom("edge", [u1, u2])]),
    });
  } else {
    // Self-join topology without recursion
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "reach", terms: [u0, u2] },
      body: andAll([atom("edge", [u0, u1]), atom("edge", [u1, u2])]),
    });
  }

  // 2. 2-predicate mutual recursion in one SCC (mut_a <-> mut_b)
  if (recursionMode === "mutual" || recursionMode === "both") {
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "mut_a", terms: [u0, u1] },
      body: atom("edge", [u0, u1]),
    });
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "mut_b", terms: [u0, u2] },
      body: andAll([atom("mut_a", [u0, u1]), atom("edge", [u1, u2])]),
    });
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "mut_a", terms: [u0, u1] },
      body: atom("mut_b", [u0, u1]),
    });
  } else if (rng.bool(0.5)) {
    // Constant / bodyless helper rule
    rules.push({
      id: nextRuleId("rh_"),
      head: {
        predicate: "mut_a",
        terms: [c(pickValue(rng, pool, pool.actorType)), c(pickValue(rng, pool, pool.actorType))],
      },
    });
  }

  // Define nonrecursive helpers when mutual recursion is disabled or not sampled.
  for (const predicate of ["mut_a", "mut_b"]) {
    if (!rules.some((rule) => rule.head.predicate === predicate)) {
      rules.push({
        id: nextRuleId("rh_"),
        head: { predicate, terms: [u0, u1] },
        body: atom("edge", [u0, u1]),
      });
    }
  }

  // 3. Chained cross-SCC recursion (stratum 2: reach2 depends on stratum 1 reach/mut_a + stratified not)
  const crossSeedPred = recursionMode === "mutual" ? "mut_a" : "reach";
  const reach2BaseItems: ConditionAst[] = [atom(crossSeedPred, [u0, u1])];
  if (rng.bool(0.5)) {
    reach2BaseItems.push(
      notAtom("blocked", [
        u0,
        rng.bool(0.6) ? { kind: "wildcard", typeName: pool.resourceType } : { kind: "wildcard" },
      ]),
    );
  }
  rules.push({
    id: nextRuleId("rh_"),
    head: { predicate: "reach2", terms: [u0, u1] },
    body: andAll(reach2BaseItems),
  });
  if (rng.bool(0.65)) {
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "reach2", terms: [u0, u2] },
      body: andAll([atom("reach2", [u0, u1]), atom("edge", [u1, u2])]),
    });
  }

  // 4. Join topologies for `link(User, Document)` at stratum 2:
  //    chain, star, diamond, disjunction (`or`), equality binding (`eq`), comparisons, negation.
  const topology = rng.pick(["chain", "star", "diamond", "disjunction", "eq-bind"] as const);

  if (topology === "chain") {
    if (pool.auxEntityType) {
      const m0 = v("m0", pool.auxEntityType);
      rules.push({
        id: nextRuleId("rh_"),
        head: { predicate: "link", terms: [u0, d0] },
        body: andAll([atom("member", [u0, m0]), atom("owns", [m0, d0])]),
      });
    } else {
      rules.push({
        id: nextRuleId("rh_"),
        head: { predicate: "link", terms: [u0, d1] },
        body: andAll([atom("direct", [u0, d0]), atom("parent", [d0, d1])]),
      });
    }
  } else if (topology === "star") {
    const items: ConditionAst[] = [atom("direct", [u0, d0]), atom("reach", [u0, u1])];
    if (hasPred("flag")) {
      const f0 = v("f0", pool.scalarType);
      items.push(atom("flag", [u0, f0]));
      items.push(cmp(rng.pick(EQ_OPS), f0, c(pickValue(rng, pool, pool.scalarType))));
    } else {
      items.push(cmp("neq", u0, u1));
    }
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "link", terms: [u0, d0] },
      body: andAll(items),
    });
  } else if (topology === "diamond") {
    // Keep distinct vars <= 3 to guarantee fast Lean active-domain grounding:
    // direct(u0, d0) AND reach(u0, u1) AND direct(u1, d0) forms a diamond over (u0 -> u1 -> d0) & (u0 -> d0)
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "link", terms: [u0, d0] },
      body: andAll([atom("direct", [u0, d0]), atom("reach", [u0, u1]), atom("direct", [u1, d0])]),
    });
  } else if (topology === "disjunction") {
    const branch1: ConditionAst = andAll([atom("direct", [u0, d0]), notAtom("blocked", [u0, d0])]);
    const branch2Items: ConditionAst[] = [atom("reach", [u0, u1]), atom("direct", [u1, d0])];
    if (opts.allowDerivedNegation && rng.bool(0.35)) {
      branch2Items.push(notAtom("mut_b", [u1, u0]));
    }
    const branch2: ConditionAst = andAll(branch2Items);
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "link", terms: [u0, d0] },
      body: { kind: "or", items: [branch1, branch2] },
    });
  } else {
    // Equality variable binding (`eq` binding an unbound head var from a global or constant)
    const docGlobal = globalOfType(pool.resourceType);
    const rhs = docGlobal ? g(docGlobal) : c(pickValue(rng, pool, pool.resourceType));
    rules.push({
      id: nextRuleId("rh_"),
      head: { predicate: "link", terms: [u0, d0] },
      body: andAll([
        atom("edge", [u0, { kind: "wildcard", typeName: pool.actorType }]),
        cmp("eq", d0, rhs),
      ]),
    });
  }

  // Always include a scalar comparison rule on `attr` so lt/lte/gt/gte/eq/neq are exercised
  const s0 = v("s0", pool.orderedScalarType);
  const scalarGlobal = globalOfType(pool.orderedScalarType);
  const scalarRhs = scalarGlobal
    ? g(scalarGlobal)
    : c(pickValue(rng, pool, pool.orderedScalarType));
  const compOp = rng.bool(0.75) ? rng.pick(ORDERED_OPS) : rng.pick(EQ_OPS);
  const attrBranch: ConditionAst[] = [
    atom("direct", [u0, d0]),
    atom("attr", [d0, s0]),
    cmp(compOp, s0, scalarRhs),
  ];
  rules.push({
    id: nextRuleId("rh_"),
    head: { predicate: "link", terms: [u0, d0] },
    body: andAll(attrBranch),
  });

  // Extra rules for large stress/shrinker fixtures
  if (opts.large) {
    for (let i = 0; i < 4; i++) {
      rules.push({
        id: nextRuleId("rh_"),
        head: { predicate: i % 2 === 0 ? "extra_a" : "extra_b", terms: [u0, d0] },
        body: andAll([
          atom("direct", [u0, d0]),
          cmp("neq", u0, c(pickValue(rng, pool, pool.actorType))),
        ]),
      });
    }
  }

  return rules;
}

function buildAuthRules(
  rng: Prng,
  predicate: "allow" | "deny",
  pool: DomainPool,
  predicates: PredicateInfo[],
  globals: SemanticBundle["declarations"]["globals"],
  nextRuleId: (prefix: string) => string,
  allowDerivedNegation: boolean,
  count: number,
): RuleAst[] {
  const rules: RuleAst[] = [];
  const u0 = v("u0", pool.actorType);
  const u1 = v("u1", pool.actorType);
  const d0 = v("d0", pool.resourceType);
  const a0 = v("a0", "string");
  const hasPred = (name: string) => predicates.some((p) => p.name === name);
  const globalOfType = (typeName: string) => globals.find((gl) => gl.typeName === typeName);
  const seenBodyless = new Set<string>();

  for (let i = 0; i < count; i++) {
    const actionVal: GroundValue = { kind: "string", value: rng.pick(pool.actions) };
    let pattern =
      i === 0 && predicate === "allow"
        ? "link"
        : rng.pick([
            "link",
            "direct-not",
            "reach-chain",
            "const-rule",
            "global-eq",
            "or-branches",
            "attr-cmp",
          ] as const);

    if (pattern === "const-rule") {
      // Constant / bodyless allow or deny rule, avoiding duplicate policy facts.
      let emitted = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        const actorVal = pickValue(rng, pool, pool.actorType);
        const resVal = pickValue(rng, pool, pool.resourceType);
        const actVal: GroundValue = { kind: "string", value: rng.pick(pool.actions) };
        const key = JSON.stringify([predicate, actorVal, actVal, resVal]);
        if (seenBodyless.has(key)) continue;
        seenBodyless.add(key);
        rules.push({
          id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
          head: {
            predicate,
            terms: [c(actorVal), c(actVal), c(resVal)],
          },
        });
        emitted = true;
        break;
      }
      if (emitted) continue;
      pattern = "link";
    }

    if (pattern === "link") {
      const items: ConditionAst[] = [atom("link", [u0, d0])];
      if (predicate === "allow" && rng.bool(0.5)) {
        items.push(notAtom("blocked", [u0, d0]));
      }
      rules.push({
        id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
        head: { predicate, terms: [u0, c(actionVal), d0] },
        body: andAll(items),
      });
      continue;
    }

    if (pattern === "direct-not") {
      const items: ConditionAst[] = [atom("direct", [u0, d0])];
      if (rng.bool(0.6)) {
        items.push(
          notAtom("blocked", [
            rng.bool(0.5) ? u0 : { kind: "wildcard", typeName: pool.actorType },
            rng.bool(0.5) ? d0 : { kind: "wildcard", typeName: pool.resourceType },
          ]),
        );
      } else if (allowDerivedNegation) {
        items.push(notAtom("reach", [u0, u0]));
      }
      rules.push({
        id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
        head: { predicate, terms: [u0, c(actionVal), d0] },
        body: andAll(items),
      });
      continue;
    }

    if (pattern === "reach-chain") {
      const reachPred = rng.pick(["reach", "mut_a", "reach2"]);
      rules.push({
        id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
        head: { predicate, terms: [u0, c(actionVal), d0] },
        body: andAll([atom(reachPred, [u0, u1]), atom("direct", [u1, d0])]),
      });
      continue;
    }

    if (pattern === "global-eq") {
      const actorGlobal = globalOfType(pool.actorType);
      const strGlobal = globalOfType("string");
      if (actorGlobal) {
        rules.push({
          id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
          head: { predicate, terms: [u0, c(actionVal), d0] },
          body: andAll([cmp("eq", u0, g(actorGlobal)), atom("direct", [{ kind: "wildcard" }, d0])]),
        });
        continue;
      }
      if (strGlobal) {
        rules.push({
          id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
          head: { predicate, terms: [u0, a0, d0] },
          body: andAll([atom("direct", [u0, d0]), cmp("eq", a0, g(strGlobal))]),
        });
        continue;
      }
      rules.push({
        id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
        head: { predicate, terms: [u0, a0, d0] },
        body: andAll([atom("direct", [u0, d0]), cmp("eq", a0, c(actionVal))]),
      });
      continue;
    }

    if (pattern === "or-branches") {
      const b1 = atom("direct", [u0, d0]);
      const b2 =
        pool.auxEntityType && hasPred("member")
          ? andAll([
              atom("member", [u0, v("m0", pool.auxEntityType)]),
              atom("owns", [v("m0", pool.auxEntityType), d0]),
            ])
          : andAll([atom("reach", [u0, u1]), atom("direct", [u1, d0])]);
      rules.push({
        id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
        head: { predicate, terms: [u0, c(actionVal), d0] },
        body: { kind: "or", items: [b1, b2] },
      });
      continue;
    }

    // attr-cmp
    const s0 = v("s0", pool.orderedScalarType);
    const scalarGlobal = globalOfType(pool.orderedScalarType);
    const rhs = scalarGlobal ? g(scalarGlobal) : c(pickValue(rng, pool, pool.orderedScalarType));
    rules.push({
      id: nextRuleId(predicate === "allow" ? "ra_" : "rd_"),
      head: { predicate, terms: [u0, c(actionVal), d0] },
      body: andAll([
        atom("direct", [u0, d0]),
        atom("attr", [d0, s0]),
        cmp(rng.pick(ALL_OPS), s0, rhs),
      ]),
    });
  }

  return rules;
}

function buildGroundFacts(
  rng: Prng,
  pool: DomainPool,
  predicates: PredicateInfo[],
  large: boolean,
): GroundFact[] {
  const facts: GroundFact[] = [];
  const cyclic = rng.bool(0.6);
  const actors = pool.valuesByType.get(pool.actorType)!;

  for (const pred of predicates) {
    if (pred.kind !== "fact") continue;
    if (pred.name === "edge") {
      if (cyclic && actors.length >= 2) {
        // Inject explicit 2-cycle or 3-cycle
        facts.push({ predicate: "edge", terms: [actors[0]!, actors[1]!] });
        facts.push({ predicate: "edge", terms: [actors[1]!, actors[0]!] });
        if (actors.length >= 3 && rng.bool(0.6)) {
          facts.push({ predicate: "edge", terms: [actors[1]!, actors[2]!] });
          if (rng.bool(0.5)) facts.push({ predicate: "edge", terms: [actors[2]!, actors[0]!] });
        }
      } else {
        // Pure DAG ordering over actor indices
        for (let i = 0; i < actors.length - 1; i++) {
          if (rng.bool(0.75)) {
            facts.push({ predicate: "edge", terms: [actors[i]!, actors[i + 1]!] });
          }
        }
      }
      continue;
    }

    const rowCount = large ? 8 : rng.int(2, 5);
    for (let i = 0; i < rowCount; i++) {
      facts.push({
        predicate: pred.name,
        terms: pred.argTypes.map((ty) => pickValue(rng, pool, ty)),
      });
    }
  }

  // Intentionally include occasional duplicate ground facts to verify duplicate invariance
  if (facts.length > 0 && rng.bool(0.5)) {
    facts.push({ ...facts[0]! });
  }
  return facts;
}

/** Physical SQL type for a logical term type; mapped timestamptz columns override int storage. */
function sqlTypeFor(
  typeName: string,
  pool: DomainPool,
  rng: Prng,
  allowMappedTimestamptz = false,
): string {
  switch (typeName) {
    case "int":
      if (pool.storageProfile === "bigint") return "bigint";
      if (allowMappedTimestamptz && pool.mappedTimestamptzUnit) {
        return `timestamptz:${pool.mappedTimestamptzUnit}`;
      }
      return pool.useSqliteDialect
        ? "integer"
        : pool.useInt64Full
          ? "bigint"
          : rng.pick(["integer", "bigint"]);
    case "bool":
      return "boolean";
    case "timestamptz":
      return pool.useSqliteDialect ? "text" : "timestamptz";
    case "string":
      return pool.useSqliteDialect ? "text" : rng.pick(["text", "varchar"]);
    default:
      // Entity columns allow mixing uuid/text/varchar only when the seed uses canonical UUIDs.
      return pool.useSqliteDialect
        ? "text"
        : pool.useUuidIds
          ? rng.pick(["uuid", "text", "varchar"])
          : rng.pick(["text", "varchar"]);
  }
}

function buildPhysicalData(
  rng: Prng,
  pool: DomainPool,
  predicates: PredicateInfo[],
  large: boolean,
): {
  tables: TableMappingDecl[];
  physicalTables: SemanticBundle["physicalTables"];
} {
  const tables: TableMappingDecl[] = [];
  const physicalTables: SemanticBundle["physicalTables"] = [];
  const factPreds = predicates.filter((p) => p.kind === "fact");
  const actors = pool.valuesByType.get(pool.actorType)!;
  const cyclic = rng.bool(0.6);

  for (const [pIndex, pred] of factPreds.entries()) {
    // Multi-@table union on at least one predicate per Level 2 seed
    const mappingCount = pIndex === 1 || (pIndex === 0 && rng.bool(0.4)) ? 2 : 1;

    for (let m = 0; m < mappingCount; m++) {
      const tableName = `tbl_${pred.name}_${m}`;
      const mappedCols = pred.argTypes.map((termType, idx) => ({
        column: `c${idx}`,
        termType,
      }));
      const filterColType = rng.pick(["bool", "int", "string"] as const);
      const extraFilterCol = "f_flag";
      const nullFilterCol = "deleted_at";
      // Mapped-column physical types: int args ride on timestamptz:s/timestamptz:ms in the
      // SDK Level 2 profile; entity/bool/string args keep their dialect-specific storage.
      const mappedColSqlTypes = mappedCols.map((col) => {
        if (pool.storageProfile && pool.entities.includes(col.termType)) {
          if (pool.storageProfile === "bigint") return "text";
          if (pool.storageProfile !== "mixed") return pool.storageProfile;
          return m === 0 ? "uuid" : "text";
        }
        return sqlTypeFor(col.termType, pool, rng, true);
      });

      const tableColumns: SemanticBundle["physicalTables"][number]["columns"] = [
        ...mappedCols.map(({ column }, idx) => ({
          name: column,
          sqlType: mappedColSqlTypes[idx]!,
          nullable: true,
        })),
        {
          name: extraFilterCol,
          sqlType: sqlTypeFor(filterColType, pool, rng),
          nullable: true,
        },
        {
          name: nullFilterCol,
          sqlType: pool.mappedTimestamptzUnit
            ? `timestamptz:${pool.mappedTimestamptzUnit}`
            : pool.useTimestamptz && !pool.useSqliteDialect
              ? "timestamptz"
              : "text",
          nullable: true,
        },
      ];

      // Nullable deleted_at timestamptz is exercised through @where(deleted_at == null).
      const where = buildWhereClause(
        rng,
        pool,
        extraFilterCol,
        nullFilterCol,
        filterColType,
        pool.mappedTimestamptzUnit !== undefined,
      );
      tables.push({
        predicate: pred.name,
        tableName,
        columns: mappedCols,
        ...(where ? { where } : {}),
      });

      const rows: Record<string, GroundValue | null>[] = [];
      const rowCount = large ? 10 : rng.int(3, 6);

      // Seed cycle edges on table 0 for `edge`
      if (pred.name === "edge" && m === 0 && cyclic && actors.length >= 2) {
        rows.push(
          makePhysicalRow(
            rng,
            pool,
            mappedCols,
            [actors[0]!, actors[1]!],
            extraFilterCol,
            nullFilterCol,
            filterColType,
            true,
          ),
          makePhysicalRow(
            rng,
            pool,
            mappedCols,
            [actors[1]!, actors[0]!],
            extraFilterCol,
            nullFilterCol,
            filterColType,
            true,
          ),
        );
      }

      for (let r = 0; r < rowCount; r++) {
        const tuple = pred.argTypes.map((ty, idx) =>
          pickCellValue(rng, pool, ty, mappedColSqlTypes[idx]),
        );
        rows.push(
          makePhysicalRow(
            rng,
            pool,
            mappedCols,
            tuple,
            extraFilterCol,
            nullFilterCol,
            filterColType,
            false,
          ),
        );
      }

      // Inject dirty rows: NULL in mapped column, NULL in @where column, omitted key, exact duplicate
      if (mappedCols.length > 0) {
        const dirtyMapped: Record<string, GroundValue | null> = {};
        for (const [idx, col] of mappedCols.entries()) {
          dirtyMapped[col.column] = pickRawCell(rng, pool, col.termType, mappedColSqlTypes[idx]);
        }
        dirtyMapped[mappedCols[0]!.column] = null;
        dirtyMapped[extraFilterCol] = pickValue(rng, pool, filterColType);
        dirtyMapped[nullFilterCol] = null;
        rows.push(dirtyMapped);
      }

      // Omitted column row (tests absent key -> null semantics)
      rows.push({});

      // Exact duplicate row
      if (rows.length > 0) {
        rows.push({ ...rows[0]! });
      }

      physicalTables.push({
        tableName,
        columns: tableColumns,
        indexes: mappedCols.map(({ column }) => ({
          name: `idx_${tableName}_${column}`,
          method: "btree",
          columns: [column],
        })),
        rows,
      });
    }
  }

  return { tables, physicalTables };
}

/** Pick a mapped-column cell: epoch int seconds/milliseconds for timestamptz columns. */
function pickCellValue(
  rng: Prng,
  pool: DomainPool,
  termType: string,
  sqlType?: string,
): GroundValue {
  if (isMappedTimestamptzSqlType(sqlType)) {
    return pickEpochCell(rng, pool);
  }
  return pickValue(rng, pool, termType);
}

function isMappedTimestamptzSqlType(sqlType: string | undefined): boolean {
  return sqlType === "timestamptz:s" || sqlType === "timestamptz:ms";
}

function pickEpochCell(rng: Prng, pool: DomainPool): GroundValue {
  if (pool.epochValues.length === 0) {
    return { kind: "int", value: "0" };
  }
  return rng.pick(pool.epochValues);
}

function pickRawCell(rng: Prng, pool: DomainPool, termType: string, sqlType?: string): GroundValue {
  const val = pickCellValue(rng, pool, termType, sqlType);
  if (val.kind === "identity") {
    // Exercise both raw string coercion and cross-type identity coercion
    const mode = rng.int(0, 2);
    if (mode === 0) return { kind: "string", value: val.id };
    if (mode === 1) {
      const otherEntity = rng.pick(pool.entities);
      return { kind: "identity", entityType: otherEntity, id: val.id };
    }
  }
  return val;
}

function makePhysicalRow(
  rng: Prng,
  pool: DomainPool,
  mappedCols: { column: string; termType: string }[],
  tuple: GroundValue[],
  extraFilterCol: string,
  nullFilterCol: string,
  filterColType: "bool" | "int" | "string",
  forceNonNullMapped: boolean,
): Record<string, GroundValue | null> {
  const row: Record<string, GroundValue | null> = {};
  for (const [i, col] of mappedCols.entries()) {
    if (!forceNonNullMapped && rng.bool(0.18)) {
      row[col.column] = null;
      continue;
    }
    const val = tuple[i]!;
    if (val.kind === "identity") {
      const mode = rng.int(0, 2);
      row[col.column] =
        mode === 0
          ? { kind: "string", value: val.id }
          : mode === 1
            ? { kind: "identity", entityType: rng.pick(pool.entities), id: val.id }
            : val;
    } else {
      row[col.column] = val;
    }
  }
  row[extraFilterCol] = rng.bool(0.25) ? null : pickValue(rng, pool, filterColType);
  row[nullFilterCol] = rng.bool(0.55)
    ? null
    : pool.mappedTimestamptzUnit
      ? pickEpochCell(rng, pool)
      : pool.useTimestamptz && !pool.useSqliteDialect
        ? pickValue(rng, pool, "timestamptz")
        : pickValue(rng, pool, "string");
  return row;
}

function buildWhereClause(
  rng: Prng,
  pool: DomainPool,
  extraFilterCol: string,
  nullFilterCol: string,
  filterColType: "bool" | "int" | "string",
  forceNullFilter = false,
): WhereAst | undefined {
  const mode = rng.int(0, 5);
  if (mode === 0) return forceNullFilter ? { kind: "is_null", column: nullFilterCol } : undefined;
  const cmpOp: ComparisonOp = rng.pick(EQ_OPS);
  const cmpClause: WhereAst = {
    kind: "cmp",
    column: extraFilterCol,
    op: cmpOp,
    value: pickValue(rng, pool, filterColType),
  };
  const isNullClause: WhereAst = { kind: "is_null", column: nullFilterCol };
  const isNotNullClause: WhereAst = { kind: "is_not_null", column: extraFilterCol };

  let clause: WhereAst;
  switch (mode) {
    case 1:
      clause = isNullClause;
      break;
    case 2:
      clause = cmpClause;
      break;
    case 3:
      clause = { kind: "and", items: [isNullClause, cmpClause] };
      break;
    case 4:
      clause = {
        kind: "or",
        items: [isNullClause, { kind: "and", items: [isNotNullClause, cmpClause] }],
      };
      break;
    default:
      clause = { kind: "or", items: [cmpClause, { kind: "is_null", column: extraFilterCol }] };
  }
  // Nullable deleted_at timestamptz columns must be reachable through a null filter.
  if (forceNullFilter && !(mode === 1 || mode === 3 || mode === 4)) {
    clause = { kind: "and", items: [isNullClause, clause] };
  }
  return clause;
}

function buildRequests(
  rng: Prng,
  pool: DomainPool,
  predicates: PredicateInfo[],
  globals: SemanticBundle["declarations"]["globals"],
  large: boolean,
): BundleRequest[] {
  const requestCount = large ? 2 : rng.int(2, 3);
  const contextPreds = predicates.filter((p) => p.kind === "fact" && p.acceptContext);
  const requests: BundleRequest[] = [];

  for (let r = 0; r < requestCount; r++) {
    const runtimeBindings: Record<string, GroundValue> = {};
    for (const gl of globals) {
      const domain = pool.valuesByType.get(gl.typeName)!;
      // Rotate values across requests so request[1] differs from request[0]
      runtimeBindings[gl.name] = domain[(r + rng.int(0, domain.length - 1)) % domain.length]!;
    }
    if (r === 1 && globals.length > 0 && requests[0]) {
      const firstGlobal = globals[0]!;
      const domain = pool.valuesByType.get(firstGlobal.typeName)!;
      const prev = requests[0].runtimeBindings[firstGlobal.name]!;
      const alt = domain.find((val) => JSON.stringify(val) !== JSON.stringify(prev));
      if (alt) runtimeBindings[firstGlobal.name] = alt;
    }

    const contextFacts: GroundFact[] = [];
    if (r > 0 || rng.bool(0.5)) {
      for (const pred of contextPreds) {
        const count = rng.int(0, 2);
        for (let k = 0; k < count; k++) {
          contextFacts.push({
            predicate: pred.name,
            terms: pred.argTypes.map((ty) => pickValue(rng, pool, ty)),
          });
        }
      }
    }

    const operations = buildOperations(rng, pool, predicates);
    requests.push({
      id: `req_${r}`,
      runtimeBindings,
      contextFacts,
      operations,
    });
  }

  return requests;
}

function buildOperations(
  rng: Prng,
  pool: DomainPool,
  predicates: PredicateInfo[],
): BundleOperation[] {
  const ops: BundleOperation[] = [];
  let opIdx = 0;
  const nextId = (prefix: string) => `${prefix}_${opIdx++}`;

  const actors = pool.valuesByType.get(pool.actorType)!;
  const docs = pool.valuesByType.get(pool.resourceType)!;
  const action = rng.pick(pool.actions);
  const actor = rng.pick(actors);

  // 1. authorize (check two actor/resource pairs)
  for (let i = 0; i < 2; i++) {
    ops.push({
      id: nextId("auth"),
      kind: "authorize",
      actor: rng.pick(actors),
      action: rng.pick(pool.actions),
      resource: rng.pick(docs),
    });
  }

  // 2. enumerate
  ops.push({
    id: nextId("enum"),
    kind: "enumerate",
    actor,
    action,
    resourceType: pool.resourceType,
  });

  // 3. filter (with shuffled candidates INCLUDING duplicates and cross-type entities)
  const filterCandidates = rng.shuffle([
    ...docs,
    docs[0]!,
    actors[0]!, // cross-type entity with matching raw ID "same"
  ]);
  ops.push({
    id: nextId("filt"),
    kind: "filter",
    actor,
    action,
    candidates: filterCandidates,
  });

  // 4. sql.exists (both correlated true and false)
  const candidateDomain = rng.shuffle([...docs, docs[0]!, actors[0]!]);
  ops.push({
    id: nextId("sqle"),
    kind: "sql.exists",
    correlated: rng.bool(0.5),
    actor,
    action,
    candidateDomain,
  });

  // 5. sql.enumerate
  ops.push({
    id: nextId("sqlen"),
    kind: "sql.enumerate",
    actor,
    action,
    resourceType: pool.resourceType,
    candidateDomain,
  });

  // 6. query (bound, free, typed-free, and repeated-free args)
  const queryPreds = rng.sampleDistinct(predicates, Math.min(3, predicates.length));
  for (const pred of queryPreds) {
    const mode = rng.int(0, 3);
    if (mode === 0 && pred.argTypes.length === 2 && pred.argTypes[0] === pred.argTypes[1]) {
      // Repeated free variable join: q(same, same)
      ops.push({
        id: nextId("qry"),
        kind: "query",
        predicate: pred.name,
        args: [
          { free: "same", typeName: pred.argTypes[0] },
          { free: "same", typeName: pred.argTypes[1] },
        ],
      });
    } else if (mode === 1) {
      // Mixed bound + free
      ops.push({
        id: nextId("qry"),
        kind: "query",
        predicate: pred.name,
        args: pred.argTypes.map((ty, idx) =>
          idx === 0
            ? { bound: pickValue(rng, pool, ty) }
            : { free: `v${idx}`, ...(rng.bool(0.5) ? { typeName: ty } : {}) },
        ),
      });
    } else if (mode === 2) {
      // All bound (0-column tuple result)
      ops.push({
        id: nextId("qry"),
        kind: "query",
        predicate: pred.name,
        args: pred.argTypes.map((ty) => ({ bound: pickValue(rng, pool, ty) })),
      });
    } else {
      // All free
      ops.push({
        id: nextId("qry"),
        kind: "query",
        predicate: pred.name,
        args: pred.argTypes.map((ty, idx) => ({
          free: `v${idx}`,
          ...(rng.bool(0.5) ? { typeName: ty } : {}),
        })),
      });
    }
  }

  return ops;
}

/** Keep the legacy operation batch available for workers without proof or fragment support. */
function addExtendedOperations(bundle: SemanticBundle, pool: DomainPool): void {
  const facts = bundle.level === "deductive" ? bundle.groundFacts : projectTables(bundle);
  for (const request of bundle.requests) {
    const exists = request.operations.find((op) => op.kind === "sql.exists");
    if (!exists || exists.kind !== "sql.exists") continue;
    const resources = pool.valuesByType.get(pool.resourceType)!;
    const available = [...facts, ...request.contextFacts];
    const grants = available.filter((f) => f.predicate === "direct");
    const inherited = grants.flatMap((grant) =>
      available
        .filter(
          (f) =>
            f.predicate === "parent" &&
            compareGroundValues(f.terms[1]!, grant.terms[1]!) === 0 &&
            !grants.some(
              (other) =>
                compareGroundValues(other.terms[0]!, grant.terms[0]!) === 0 &&
                compareGroundValues(other.terms[1]!, f.terms[0]!) === 0,
            ),
        )
        .map((parent) => [grant.terms[0]!, parent.terms[0]!]),
    )[0];
    const terms = inherited ?? grants[0]?.terms ?? [exists.actor, resources[0]!];
    request.operations.push(
      {
        id: "prove_role",
        kind: "prove",
        predicate: "has_role",
        terms: [terms[0]!, { kind: "string", value: "read" }, terms[1]!],
      },
      {
        id: "prove_missing",
        kind: "prove",
        predicate: "has_role",
        terms: [terms[0]!, { kind: "string", value: "missing" }, terms[1]!],
      },
    );
    const actors = [
      terms[0]!,
      pool.valuesByType
        .get(pool.actorType)!
        .find((actor) => compareGroundValues(actor, terms[0]!) !== 0)!,
    ];
    const pairs = actors.flatMap((actor) =>
      resources.map((resource) => [actor, resource] as [GroundValue, GroundValue]),
    );
    for (const mode of ["correlated", "semi-join"] as const) {
      for (const traversal of ["actor", "resource"] as const) {
        request.operations.push({
          ...exists,
          id: `exists_${mode}_${traversal}`,
          correlated: mode === "correlated",
          mode,
          traversal,
          actorColumn: "actor_id",
          resourceColumn: "resource_id",
          pairs,
          fragments: [
            { action: exists.action },
            { action: exists.action === "read" ? "write" : "read" },
          ],
        });
      }
    }
  }
}

function addProofGoals(bundle: SemanticBundle, pool: DomainPool) {
  const rng = new Prng("proof:" + bundle.seed);
  const facts = bundle.level === "deductive" ? bundle.groundFacts : projectTables(bundle);
  const read: GroundValue = { kind: "string", value: "read" };
  for (const request of bundle.requests) {
    const available = [...facts, ...request.contextFacts];
    const grants = available.filter((f) => f.predicate === "direct");
    const parents = available.filter((f) => f.predicate === "parent");
    const same = (a: GroundValue, b: GroundValue) => compareGroundValues(a, b) === 0;
    const inherited = grants.flatMap((grant) =>
      parents.filter((p) => same(p.terms[1], grant.terms[1])).map((parent) => ({ grant, parent })),
    );
    const goals: GroundFact[] = [];
    const path = inherited.length ? rng.pick(inherited) : undefined;
    const grant = path?.grant ?? (grants.length ? rng.pick(grants) : undefined);
    if (grant) goals.push({ predicate: "has_role", terms: [grant.terms[0], read, grant.terms[1]] });
    if (path) {
      goals.push({ predicate: "has_ancestor", terms: path.parent.terms });
      goals.push({
        predicate: "has_role",
        terms: [path.grant.terms[0], read, path.parent.terms[0]],
      });
    }
    const edges = available.filter((f) => f.predicate === "edge");
    const cycles = edges.filter((e) =>
      edges.some((other) => same(other.terms[0], e.terms[1]) && same(other.terms[1], e.terms[0])),
    );
    if (cycles.length && bundle.rules.helpers.some((r) => r.head.predicate === "reach")) {
      const actor = rng.pick(cycles).terms[0];
      goals.push({ predicate: "reach", terms: [actor, actor] });
    }
    const blocked = available.filter((f) => f.predicate === "blocked");
    if (blocked.length) {
      // Prefer a blocked fact whose grant survives when deny rules are removed.
      const probes: BundleOperation[] = blocked.map((fact, i) => ({
        id: "probe_" + i,
        kind: "authorize",
        actor: fact.terms[0],
        action: "read",
        resource: fact.terms[1],
      }));
      const input = { ...bundle, requests: [{ ...request, operations: probes }] };
      const decisions = evaluateBundle(input)[0].operations;
      const allowed = evaluateBundle({ ...input, rules: { ...bundle.rules, denies: [] } })[0]
        .operations;
      const overrides = blocked.filter((_, i) => {
        const full = decisions[i].result;
        const grantOnly = allowed[i].result;
        return (
          full.kind === "boolean" && !full.value && grantOnly.kind === "boolean" && grantOnly.value
        );
      });
      goals.push(rng.pick(overrides.length ? overrides : blocked));
    }
    if (!goals.length && available.length) goals.push(rng.pick(available));
    goals.push({
      predicate: "has_role",
      terms: [
        pickValue(rng, pool, pool.actorType),
        { kind: "string", value: "missing" },
        pickValue(rng, pool, pool.resourceType),
      ],
    });
    for (const [i, goal] of goals.entries())
      request.operations.push({ ...goal, id: "proof_" + i, kind: "prove" });
  }
}

import type { GroundValue, ComparisonOp } from "./types.js";
const ranks = { bool: 0, int: 1, timestamptz: 2, string: 3, identity: 4 };
const encoder = new TextEncoder();
function bytes(a: string, b: string): number {
  const x = encoder.encode(a),
    y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i]! - y[i]!;
  }
  return x.length - y.length;
}
function integer(a: string, b: string): number {
  const x = BigInt(a),
    y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
/** Compare values in canonical order. */
export function compareGroundValues(a: GroundValue, b: GroundValue): number {
  if (a.kind !== b.kind) return ranks[a.kind] - ranks[b.kind];
  switch (a.kind) {
    case "bool":
      return Number(a.value) - Number((b as typeof a).value);
    case "int":
      return integer(a.value, (b as typeof a).value);
    case "timestamptz":
      return integer(a.epochMicros, (b as typeof a).epochMicros);
    case "string":
      return bytes(a.value, (b as typeof a).value);
    case "identity":
      return bytes(a.entityType, (b as typeof a).entityType) || bytes(a.id, (b as typeof a).id);
  }
}

export function compareTuples(a: GroundValue[], b: GroundValue[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareGroundValues(a[i]!, b[i]!);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

export function uniqueTuples(tuples: GroundValue[][]): GroundValue[][] {
  return [...tuples]
    .sort(compareTuples)
    .filter((tuple, i, sorted) => i === 0 || compareTuples(tuple, sorted[i - 1]!) !== 0);
}

export function matchesComparison(op: ComparisonOp, a: GroundValue, b: GroundValue): boolean {
  const order = compareGroundValues(a, b);
  if (op === "eq") return order === 0;
  if (op === "neq") return order !== 0;
  if (a.kind !== b.kind || !["int", "string", "timestamptz"].includes(a.kind)) return false;
  switch (op) {
    case "lt":
      return order < 0;
    case "lte":
      return order <= 0;
    case "gt":
      return order > 0;
    case "gte":
      return order >= 0;
  }
}
export function valueType(value: GroundValue): string {
  return value.kind === "identity" ? value.entityType : value.kind;
}

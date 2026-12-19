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
/** Convert epoch microseconds to a proleptic Gregorian UTC timestamp.
 * Euclidean division preserves a nonnegative fractional second before the epoch.
 */
export function formatUtcTimestamptz(epochMicros: string): string {
  const epoch = BigInt(epochMicros);
  const micros = ((epoch % 1000000n) + 1000000n) % 1000000n;
  const seconds = (epoch - micros) / 1000000n;
  const clock = ((seconds % 86400n) + 86400n) % 86400n;
  const days = (seconds - clock) / 86400n;

  // Gregorian calendar conversion using 400-year eras, including extended years.
  const shifted = days + 719468n;
  const dayOfEra = ((shifted % 146097n) + 146097n) % 146097n;
  const era = (shifted - dayOfEra) / 146097n;
  const yearOfEra = (dayOfEra - dayOfEra / 1460n + dayOfEra / 36524n - dayOfEra / 146096n) / 365n;
  const dayOfYear = dayOfEra - (365n * yearOfEra + yearOfEra / 4n - yearOfEra / 100n);
  const monthIndex = (5n * dayOfYear + 2n) / 153n;
  const day = dayOfYear - (153n * monthIndex + 2n) / 5n + 1n;
  const month = monthIndex + (monthIndex < 10n ? 3n : -9n);
  const year = era * 400n + yearOfEra + (month <= 2n ? 1n : 0n);
  const pad = (value: bigint, width = 2) => value.toString().padStart(width, "0");
  const yearText =
    year < 0n ? "-" + pad(-year, 6) : year > 9999n ? "+" + pad(year, 6) : pad(year, 4);
  const date = yearText + "-" + pad(month) + "-" + pad(day);
  const time = pad(clock / 3600n) + ":" + pad((clock / 60n) % 60n) + ":" + pad(clock % 60n);
  return date + "T" + time + (micros === 0n ? "" : "." + pad(micros, 6)) + "Z";
}

/** Normalize the wire representation of equal timestamp values. */
export function canonicalizeGroundValue(value: GroundValue): GroundValue {
  if (value.kind !== "timestamptz") return value;
  return { ...value, iso: formatUtcTimestamptz(value.epochMicros) };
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

/**
 * Deterministic xoshiro128** PRNG seeded from arbitrary strings or integers.
 */
export class Prng {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  constructor(seed: string | number) {
    let h = hashSeed(String(seed));
    this.s0 = splitMix32((h = (h + 0x9e3779b9) >>> 0));
    this.s1 = splitMix32((h = (h + 0x9e3779b9) >>> 0));
    this.s2 = splitMix32((h = (h + 0x9e3779b9) >>> 0));
    this.s3 = splitMix32((h = (h + 0x9e3779b9) >>> 0));
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) {
      this.s0 = 0x6d2b79f5;
    }
  }

  /** Return a uniform unsigned 32-bit integer. */
  nextUint32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5), 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** Return a float in [0, 1). */
  float(): number {
    return this.nextUint32() / 0x100000000;
  }

  /** Return true with the given probability in [0, 1]. */
  bool(probability = 0.5): boolean {
    return this.float() < probability;
  }

  /** Return an integer in [min, maxInclusive]. */
  int(min: number, maxInclusive: number): number {
    if (maxInclusive < min) {
      throw new Error(`Invalid integer range [${min}, ${maxInclusive}]`);
    }
    const span = maxInclusive - min + 1;
    return min + (this.nextUint32() % span);
  }

  /** Pick one element uniformly from a non-empty array. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error("Cannot pick from empty array");
    return items[this.int(0, items.length - 1)]!;
  }

  /** Pick one value according to positive integer weights. */
  weighted<T>(entries: readonly [weight: number, value: T][]): T {
    let total = 0;
    for (const [weight] of entries) total += weight;
    if (total <= 0) throw new Error("Weighted entries must have positive total weight");
    let target = this.int(0, total - 1);
    for (const [weight, value] of entries) {
      if (target < weight) return value;
      target -= weight;
    }
    return entries[entries.length - 1]![1];
  }

  /** Return a deterministically shuffled shallow copy of the array. */
  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = copy[i]!;
      copy[i] = copy[j]!;
      copy[j] = tmp;
    }
    return copy;
  }

  /** Sample up to count distinct items without replacement. */
  sampleDistinct<T>(items: readonly T[], count: number): T[] {
    return this.shuffle(items).slice(0, Math.min(count, items.length));
  }

  /** Derive an independent child PRNG from the current state and a label. */
  fork(label: string): Prng {
    return new Prng(`${this.nextUint32()}:${this.nextUint32()}:${label}`);
  }
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

function hashSeed(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function splitMix32(a: number): number {
  a |= 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (t ^ (t >>> 14)) >>> 0 || 1;
}

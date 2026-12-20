import type { SdkFilter } from "./targets.js";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { generateBundle } from "./generator.js";
import { Prng } from "./prng.js";
import { goBinary, tsCli, workspaceRoot } from "./targets.js";

/** One malformed-`.vd` (and optionally malformed host-SQL) negative fuzz case. */
export type NegativeCase = {
  id: string;
  policyVd: string;
  inlineSql?: string;
  /** Mutation family recorded for scorecard buckets and fixture naming. */
  mutation: string;
};

/** Normalized NDJSON response emitted by `--negative-stdio` workers. */
export type NegativeWorkerResponse =
  | { id: string; ok: true; rejected?: boolean }
  | { id: string; ok: false; error: { code: string; message: string } };

/** Fatal watchdog outcome: the worker hung on one request and was killed. */
export class NegativeWatchdogError extends Error {
  constructor(
    readonly code: "HANG" | "CRASH",
    message: string,
  ) {
    super(message);
  }
}

type NegativeFailure = { signature: string; detail: string; known: boolean };

export type NegativeOptions = {
  sdk?: SdkFilter;
  /** Deterministic malformed-`.vd`/host-SQL cases, default 1,000. */
  seeds?: number;
  seedPrefix?: string;
  /** Per-request watchdog timeout in milliseconds, default 5,000. */
  timeoutMs?: number;
  /** Treat the modeled upstream `verdict-go` panic as fatal. */
  strict?: boolean;
};

export type NegativeCampaignSummary = {
  requested: number;
  completed: number;
  scores: Record<"go-negative" | "ts-negative", Score>;
  elapsedMs: number;
  fatal: boolean;
};

type Score = {
  passed: number;
  failed: number;
  signatures: Record<string, number>;
};

/** Host SQL snippets fed to `sqlgen.InlineSQL` through the Go negative worker. */
const INLINE_SQL_SNIPPETS = [
  `SELECT c.id FROM docs AS c WHERE verdict.is_authorized(User($1::text), 'read', Document(c.id::text))`,
  `SELECT c.id FROM docs AS c WHERE verdict.is_authorized(User($1::text), 'read', Document(c.id::text), $g_0 => $2::text)`,
  `SELECT c.id FROM docs AS c WHERE verdict.is_authorized(User($1::text), 'read', Document(c.id))`,
  `SELECT c.id FROM docs AS c WHERE c.x = 1 OR verdict.is_authorized(User($1::text), 'read', Document(c.id::text))`,
  `SELECT c.id FROM docs AS c JOIN verdict.authorized_ids(User($1::text), 'read', Document) AS permitted(id) ON permitted.id = c.id`,
  `SELECT c.id FROM docs AS c WHERE verdict.is_authorized(Foo($1::text), 'read', Document(c.id::text))`,
  `SELECT c.id FROM docs AS c WHERE verdict.is_authorized(User($1::text), 'read')`,
  `SELECT c.id FROM docs AS c WHERE verdict.is_authorized(User($1::text), 'read', Document(c.id::text`,
  `SELECT c.id FROM docs AS c WHERE verdict.authorized_ids(User($1::text), 'read', Document)`,
  `SELECT c.\u0000 FROM docs`,
  `SELECT c.id FROM docs AS c WHERE verdict.is_authorized(User('unterminated), 'read', Document(c.id::text))`,
];

/**
 * Deterministically mutate a valid rendered policy into a malformed `.vd` program:
 * token truncation, garbled declarations, invalid `@table` types and `@where` operators,
 * cyclic negation, unbound variables, mismatched arities, stray NUL bytes and lone
 * surrogates, deeply nested parens, unparenthesized `or`, untyped `@table` arguments
 * (the known `verdict-go@0.3.0-alpha.10` panic), stray braces, and invalid database names.
 */
export function mutatePolicyVd(rng: Prng, policy: string): { policyVd: string; mutation: string } {
  const lines = policy.split("\n");
  const mutation = rng.weighted([
    [3, "truncate"],
    [2, "garble-decl"],
    [2, "bad-table-type"],
    [1, "bad-where-op"],
    [2, "cyclic-negation"],
    [2, "unbound-var"],
    [2, "arity-mismatch"],
    [1, "nul-byte"],
    [1, "lone-surrogate"],
    [1, "deep-parens"],
    [2, "unparenthesized-or"],
    [2, "untyped-table-arg"],
    [1, "stray-brace"],
    [1, "bad-database"],
  ]);
  switch (mutation) {
    case "truncate": {
      const cut = rng.int(1, Math.max(1, policy.length - 1));
      return { policyVd: policy.slice(0, cut), mutation };
    }
    case "garble-decl": {
      const index = lines.findIndex((line) => line.startsWith("declare "));
      if (index >= 0) lines[index] = lines[index]!.replace("declare", "deeclare");
      return { policyVd: lines.join("\n"), mutation };
    }
    case "bad-table-type": {
      const replaced = policy.replace(/: "[a-z]+"/, `: "not_a_sql_type"`);
      return { policyVd: replaced, mutation };
    }
    case "bad-where-op": {
      const whereIndex = policy.indexOf("@where(");
      if (whereIndex < 0) return { policyVd: `${policy}\n@where(f_flag <> null)\n`, mutation };
      const head = policy.slice(0, whereIndex);
      const tail = policy.slice(whereIndex).replace("==", "<>");
      return { policyVd: head + tail, mutation };
    }
    case "cyclic-negation":
      return {
        policyVd: `${policy}\ndeclare loop(User);\nloop(x: User) if not loop(x);\n`,
        mutation,
      };
    case "unbound-var":
      return {
        policyVd: `${policy}\ndeclare ghost(User, Document);\nallow(u: User, "read", d: Document) if ghost(q, w);\n`,
        mutation,
      };
    case "arity-mismatch":
      return {
        policyVd: `${policy}\nallow(u: User, "read", d: Document) if direct(u);\n`,
        mutation,
      };
    case "nul-byte": {
      const at = rng.int(0, policy.length);
      return { policyVd: policy.slice(0, at) + "\u0000" + policy.slice(at), mutation };
    }
    case "lone-surrogate": {
      const at = rng.int(0, policy.length);
      return { policyVd: policy.slice(0, at) + "\ud800" + policy.slice(at), mutation };
    }
    case "deep-parens":
      return {
        policyVd: `${policy}\ndeclare deep(User, Document);\ndeep(u: User, d: Document) if direct(u, ${"(".repeat(64)}d${")".repeat(64)});\n`,
        mutation,
      };
    case "unparenthesized-or":
      return {
        policyVd: `${policy}\nallow(u: User, "read", d: Document) if direct(u, d) or edge(u, u) and blocked(u, d);\n`,
        mutation,
      };
    case "untyped-table-arg":
      // Known verdict-go@0.3.0-alpha.10 panic: untyped `@table` argument
      // (sources.go slice bounds out of range).
      return {
        policyVd: `${policy}\n@table("tbl_neg_probe", c0: "text") declare neg_probe(foo);\n`,
        mutation,
      };
    case "stray-brace":
      return { policyVd: `${policy}\n}\n`, mutation };
    default:
      return { policyVd: policy.replace(/@database\("[a-z]+"\)/, '@database("oracle")'), mutation };
  }
}

const BUILTIN_LOWERCASE_DECL_TERMS = new Set([
  "int",
  "string",
  "boolean",
  "primitive",
  "true",
  "false",
]);

/** Advance past a balanced `(...)` group (skipping string literals), returning index after `)`. */
function skipBalancedParens(source: string, openParenIndex: number): number {
  if (source[openParenIndex] !== "(") return -1;
  let depth = 0;
  let inString = false;
  for (let i = openParenIndex; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Does the policy declare any `@table(...) [@where(...)] declare <pred>(...);` argument
 * whose term (after stripping an optional `<label>:` prefix) is an untyped lowercase/underscore
 * identifier rather than a known builtin (`int`, `string`, `boolean`, `primitive`, `true`, `false`)
 * or an uppercase entity type?
 */
export function declaresUntypedTableArg(policyVd: string): boolean {
  let cursor = 0;
  while (cursor < policyVd.length) {
    const tableAt = policyVd.indexOf("@table", cursor);
    if (tableAt < 0) return false;
    cursor = tableAt + "@table".length;
    while (cursor < policyVd.length && /\s/.test(policyVd[cursor]!)) cursor++;
    const afterTable = skipBalancedParens(policyVd, cursor);
    if (afterTable < 0) continue;
    let pos = afterTable;
    while (pos < policyVd.length && /\s/.test(policyVd[pos]!)) pos++;
    if (policyVd.startsWith("@where", pos)) {
      pos += "@where".length;
      while (pos < policyVd.length && /\s/.test(policyVd[pos]!)) pos++;
      const afterWhere = skipBalancedParens(policyVd, pos);
      if (afterWhere < 0) continue;
      pos = afterWhere;
      while (pos < policyVd.length && /\s/.test(policyVd[pos]!)) pos++;
    }
    const declMatch = /^declare\s+[A-Za-z_]\w*\s*\(/.exec(policyVd.slice(pos));
    if (!declMatch) continue;
    const argsOpen = pos + declMatch[0].length - 1;
    const afterArgs = skipBalancedParens(policyVd, argsOpen);
    if (afterArgs < 0) continue;
    let semiPos = afterArgs;
    while (semiPos < policyVd.length && /\s/.test(policyVd[semiPos]!)) semiPos++;
    if (policyVd[semiPos] !== ";") continue;
    const rawArgs = policyVd.slice(argsOpen + 1, afterArgs - 1).split(",");
    for (const rawArg of rawArgs) {
      const term = rawArg
        .trim()
        .replace(/^[A-Za-z_]\w*\s*:\s*/, "")
        .trim();
      if (/^[a-z_]\w*$/.test(term) && !BUILTIN_LOWERCASE_DECL_TERMS.has(term)) {
        return true;
      }
    }
    cursor = semiPos + 1;
  }
  return false;
}

/**
 * Deterministically generate one negative case from a seed: a Level 1 or Level 2 valid
 * policy mutated by family, optionally carrying a (malformed) host-SQL snippet.
 */
export function generateNegativeCase(seed: string): NegativeCase {
  const rng = new Prng(`negative:${seed}`);
  const level = rng.bool(0.5) ? "deductive" : "physical-sql";
  const base = generateBundle({
    seed: `neg-base-${seed}`,
    level,
    allowTimestamptz: false,
    allowNullaryPredicates: false,
    ...(level === "physical-sql"
      ? { dialect: rng.bool(0.5) ? ("pg" as const) : ("sqlite" as const) }
      : {}),
  });
  const { policyVd, mutation } = mutatePolicyVd(rng, base.renderedPolicyVd);
  const inlineSql = rng.bool(0.5) ? rng.pick(INLINE_SQL_SNIPPETS) : undefined;
  return {
    id: seed,
    policyVd,
    ...(inlineSql !== undefined ? { inlineSql } : {}),
    mutation,
  };
}

/**
 * Persistent NDJSON negative worker client with a per-request watchdog: a request that
 * exceeds `timeoutMs` gets its subprocess killed and fails fatally with `HANG`; a worker
 * that exits with a pending request fails fatally with `CRASH`.
 */
export class NegativeWorker {
  private readonly pending = new Map<
    string,
    {
      resolve: (response: NegativeWorkerResponse) => void;
      reject: (error: Error) => void;
    }
  >();
  private stderr = "";
  private closed = false;
  private exited = false;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly label: string,
  ) {
    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let response: NegativeWorkerResponse;
      try {
        response = JSON.parse(line) as NegativeWorkerResponse;
      } catch (error) {
        this.failAll(new Error(`Invalid JSON from ${this.label}: ${String(error)}`));
        return;
      }
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      entry.resolve(response);
    });
    this.child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.on("error", (error) => this.failAll(error));
    this.child.on("close", (code, signal) => {
      this.exited = true;
      if (!this.closed && this.pending.size > 0) {
        this.failAll(
          new NegativeWatchdogError(
            "CRASH",
            `${this.label} exited unexpectedly (code=${code}, signal=${signal}): ${this.stderr.trim().slice(0, 400)}`,
          ),
        );
      }
    });
  }

  evaluate(request: NegativeCase, timeoutMs: number): Promise<NegativeWorkerResponse> {
    if (this.closed) return Promise.reject(new Error(`${this.label} worker is closed`));
    if (this.exited) {
      return Promise.reject(
        new NegativeWatchdogError(
          "CRASH",
          `${this.label} already exited before negative request ${request.id}: ${this.stderr.trim().slice(0, 400)}`,
        ),
      );
    }
    return new Promise((resolvePromise, rejectPromise) => {
      const entry = {
        resolve: (response: NegativeWorkerResponse) => {
          clearTimeout(timer);
          this.pending.delete(request.id);
          resolvePromise(response);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          this.pending.delete(request.id);
          rejectPromise(error);
        },
      };
      this.pending.set(request.id, entry);
      const timer = setTimeout(() => {
        this.pending.delete(request.id);
        this.child.kill("SIGKILL");
        rejectPromise(
          new NegativeWatchdogError(
            "HANG",
            `${this.label} exceeded ${timeoutMs}ms watchdog on negative request ${request.id} (${request.mutation}); killed`,
          ),
        );
      }, timeoutMs);
      this.child.stdin.write(JSON.stringify(request) + "\n", (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(request.id);
          rejectPromise(error);
        }
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end();
    if (this.exited) return;
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolvePromise();
      }, 2000);
      this.child.once("close", () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
  }

  private failAll(error: Error): void {
    for (const [, entry] of this.pending) entry.reject(error);
    this.pending.clear();
  }
}

/** Spawn the Go (`--negative-stdio`) or TypeScript negative worker. */
export function createNegativeWorker(kind: "go" | "ts"): NegativeWorker {
  return kind === "go"
    ? new NegativeWorker(
        spawn(goBinary, ["--negative-stdio"], { stdio: ["pipe", "pipe", "pipe"] }),
        "go-negative",
      )
    : new NegativeWorker(
        spawn(process.execPath, [tsCli, "--negative-stdio"], { stdio: ["pipe", "pipe", "pipe"] }),
        "ts-negative",
      );
}

function classifyNegativeFailure(
  engine: "go-negative" | "ts-negative",
  request: NegativeCase,
  error: { code: string; message: string },
): NegativeFailure {
  if (
    engine === "go-negative" &&
    error.code === "PANIC" &&
    error.message.includes("slice bounds out of range") &&
    error.message.includes("sources.go") &&
    declaresUntypedTableArg(request.policyVd)
  ) {
    return { signature: "untyped-table-arg-panic", detail: error.message, known: false };
  }
  return {
    signature: error.code.toLowerCase().replace(/[^a-z0-9_-]/g, "-"),
    detail: error.message,
    known: false,
  };
}

/**
 * Shrink a panicking policy by dropping lines that are not required to keep the same panic
 * signature, producing a minimal canonical fixture.
 */
async function shrinkNegativePolicy(
  worker: NegativeWorker,
  request: NegativeCase,
  timeoutMs: number,
): Promise<string> {
  let policyVd = request.policyVd;
  let changing = true;
  while (changing) {
    changing = false;
    const lines = policyVd.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const candidate = [...lines.slice(0, i), ...lines.slice(i + 1)].join("\n");
      if (!candidate.trim()) continue;
      const probe: NegativeCase = { ...request, id: `${request.id}-shrink`, policyVd: candidate };
      try {
        const response = await worker.evaluate(probe, timeoutMs);
        if (
          !response.ok &&
          classifyNegativeFailure("go-negative", probe, response.error).signature ===
            "untyped-table-arg-panic"
        ) {
          lines.splice(i, 1);
          i--;
          changing = true;
          policyVd = lines.join("\n");
        }
      } catch {
        return policyVd;
      }
    }
  }
  return policyVd;
}

/**
 * Run the deterministic negative malformed-`.vd` / malformed-host-SQL campaign across the
 * Go and TypeScript SDK workers. Every case must return a structured response (a clean
 * `rejected` or compile) without panicking, crashing, or hanging: an unknown panic or an
 * `EVALUATION_ERROR` on the TS worker is fatal, a watchdog `HANG` or worker `CRASH` is
 * always fatal, including a recurrence of the `untyped-table-arg-panic`.
 */
export async function runNegativeCampaign(
  options: NegativeOptions,
): Promise<NegativeCampaignSummary> {
  const seeds = options.seeds ?? 1000;
  if (!Number.isInteger(seeds) || seeds < 1) throw new Error(`seeds must be a positive integer`);
  const prefix = options.seedPrefix ?? "neg";
  const timeoutMs = options.timeoutMs ?? 5000;
  const started = performance.now();
  const cases = Array.from({ length: seeds }, (_, i) => generateNegativeCase(`${prefix}-${i}`));
  const scores: Record<"go-negative" | "ts-negative", Score> = {
    "go-negative": { passed: 0, failed: 0, signatures: {} },
    "ts-negative": { passed: 0, failed: 0, signatures: {} },
  };
  const recorded = new Set<string>();
  let fatal = false;
  let completed = 0;
  const goWorker = options.sdk === "ts" ? undefined : createNegativeWorker("go");
  const tsWorker = options.sdk === "go" ? undefined : createNegativeWorker("ts");

  try {
    for (const request of cases) {
      const entries: ["go-negative" | "ts-negative", NegativeWorker][] = [
        ...(goWorker ? [["go-negative", goWorker] as ["go-negative", NegativeWorker]] : []),
        ...(tsWorker ? [["ts-negative", tsWorker] as ["ts-negative", NegativeWorker]] : []),
      ];
      for (const [engine, worker] of entries) {
        let response: NegativeWorkerResponse;
        try {
          response = await worker.evaluate(request, timeoutMs);
        } catch (error) {
          scores[engine].failed++;
          const signature = error instanceof NegativeWatchdogError ? error.code : "WORKER_ERROR";
          scores[engine].signatures[signature] = (scores[engine].signatures[signature] ?? 0) + 1;
          // HANG and CRASH are fatal by contract; an I/O failure is equally fatal.
          fatal = true;
          console.error(
            `${engine} ${request.id} (${request.mutation}): ${signature}: ${error instanceof Error ? error.message : String(error)}`,
          );
          break;
        }
        if (response.ok) {
          scores[engine].passed++;
          continue;
        }
        const failure = classifyNegativeFailure(engine, request, response.error);
        scores[engine].failed++;
        scores[engine].signatures[failure.signature] =
          (scores[engine].signatures[failure.signature] ?? 0) + 1;
        if (options.strict || !failure.known) fatal = true;
        const key = `${engine}-${failure.signature}`;
        const directory = resolve(
          workspaceRoot,
          "reproducers",
          engine === "go-negative" ? "go-0.3.0-alpha.10" : "ts-0.3.0-alpha.0",
        );
        const name = failure.known ? failure.signature : `${request.id}-${failure.signature}`;
        const reproducerPath = resolve(directory, `${name}.json`);
        if (failure.known && recorded.has(key)) continue;
        if (failure.known && existsSync(reproducerPath)) {
          recorded.add(key);
          continue;
        }
        recorded.add(key);
        console.error(
          `${engine} ${request.id} (${request.mutation}): ${failure.signature}: ${failure.detail.slice(0, 300)}`,
        );
        let fixture: Record<string, unknown>;
        if (failure.signature === "untyped-table-arg-panic" && engine === "go-negative") {
          const policyVd = await shrinkNegativePolicy(goWorker!, request, timeoutMs);
          fixture = { id: failure.signature, policyVd };
        } else {
          fixture = { id: failure.signature, request };
        }
        await mkdir(directory, { recursive: true });
        await writeFile(reproducerPath, JSON.stringify(fixture, null, 2) + "\n");
      }
      completed++;
      if (completed % 200 === 0) {
        console.log(
          `Negative: ${completed}/${seeds} cases (${((performance.now() - started) / 1000).toFixed(1)}s)`,
        );
      }
      if (fatal) break;
    }
  } finally {
    await Promise.all([goWorker?.close(), tsWorker?.close()]);
  }

  return {
    requested: seeds,
    completed,
    scores,
    elapsedMs: performance.now() - started,
    fatal,
  };
}

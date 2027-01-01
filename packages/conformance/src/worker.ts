import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { FrontendRequest, FrontendResult } from "./blood-oracle.js";
import type {
  OperationResult,
  RequestResult,
  SemanticBundle,
  ScriptBundle,
  WorkerResponse,
} from "@useverdict/oracle";
/** Terminate a worker and its subprocesses. */
export function killWorker(child: ChildProcessWithoutNullStreams): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      /* Already exited. */
    }
  }
  child.kill("SIGKILL");
}
export class WorkerFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Production workers can report a documented capability limit for an individual operation. */
export type TargetOperationResult = OperationResult | { kind: "unsupported"; reason: string };
export type Telemetry = { sql: string[]; paramCount: number; explain?: unknown };
export type TargetRequestResult = {
  id: string;
  operations: { id: string; result: TargetOperationResult; telemetry?: Telemetry }[];
};
export type WorkerResponseFor<R extends TargetRequestResult> =
  | { id: string; ok: true; requests: R[] }
  | Extract<WorkerResponse, { ok: false }>;
export type TargetWorkerResponse = WorkerResponseFor<TargetRequestResult>;

/**
 * Persistent NDJSON stdio client for a SemanticBundle worker.
 */
type Response<T> = ({ id: string; ok: true } & T) | Extract<WorkerResponse, { ok: false }>;
class StdioWorker<T, Result> {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    string,
    { resolve: (value: Result) => void; reject: (error: Error) => void }
  >();
  private nextId = 0;
  private stderr = "";
  private closed = false;
  private failure?: Error;
  private exited = false;

  constructor(
    executable: string,
    args: string[],
    label: string,
    cwd: string | undefined,
    decode: (response: T) => Result,
  ) {
    this.child = spawn(executable, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
      detached: process.platform !== "win32",
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let response: Response<T>;
      try {
        response = JSON.parse(line) as Response<T>;
      } catch (error) {
        this.failAll(new Error(`Invalid JSON from ${label}: ${String(error)}`));
        return;
      }
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      if (response.ok) {
        try {
          entry.resolve(decode(response));
        } catch (error) {
          entry.reject(new WorkerFailure("INVALID_TELEMETRY", String(error)));
        }
      } else {
        entry.reject(new WorkerFailure(response.error.code, response.error.message));
      }
    });
    this.child.on("error", (error) => this.failAll(error));
    this.child.stdin.on("error", (error) => this.failAll(error));
    this.child.on("close", (code, signal) => {
      this.exited = true;
      if (!this.closed) {
        this.failAll(
          new Error(
            `${label} exited unexpectedly (code=${code}, signal=${signal}): ${this.stderr.trim()}`,
          ),
        );
      }
    });
  }

  protected send(payloadBody: object): Promise<Result> {
    if (this.closed) return Promise.reject(new Error("BundleWorker is closed"));
    if (this.failure) return Promise.reject(this.failure);
    const id = `req_${this.nextId++}`;
    return new Promise<Result>((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      const payload = JSON.stringify({ id, ...payloadBody }) + "\n";
      this.child.stdin.write(payload, (error) => {
        if (error) {
          this.pending.delete(id);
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
        killWorker(this.child);
        resolvePromise();
      }, 2000);
      this.child.once("close", () => {
        clearTimeout(timer);
        resolvePromise();
      });
    });
  }

  private failAll(error: Error): void {
    this.failure = error;
    for (const [, entry] of this.pending) entry.reject(error);
    this.pending.clear();
  }
}

export class BundleWorker<R extends TargetRequestResult = RequestResult> extends StdioWorker<
  { requests: R[] },
  R[]
> {
  constructor(
    executable: string,
    args = ["--stdio"],
    label = "worker",
    cwd?: string,
    requireTelemetry = false,
  ) {
    super(executable, args, label, cwd, (response) => {
      validateTelemetry(response.requests, requireTelemetry);
      return response.requests;
    });
  }
  evaluate(bundle: SemanticBundle) {
    return this.send({ bundle });
  }
  evaluateScript(scriptBundle: ScriptBundle) {
    return this.send({ scriptBundle });
  }
}

export class FrontendWorker extends StdioWorker<FrontendResult, FrontendResult> {
  constructor(command: WorkerCommand) {
    super(command.executable, command.args, command.name, command.cwd, (response) => {
      if (typeof response.accepted !== "boolean") throw Error("Invalid frontend response");
      return response;
    });
  }
  frontend(request: FrontendRequest) {
    return this.send({ op: "frontend", ...request });
  }
}

/**
 * Compare two canonical RequestResult arrays and return a concise mismatch description, or null.
 */
export function diffRequestResults(
  leftLabel: string,
  left: TargetRequestResult[],
  rightLabel: string,
  right: TargetRequestResult[],
  allowUnsupportedTarget = false,
): string | null {
  if (left.length !== right.length) {
    return `${leftLabel} returned ${left.length} requests vs ${rightLabel} returned ${right.length}`;
  }
  for (let r = 0; r < left.length; r++) {
    const lr = left[r]!;
    const rr = right[r]!;
    if (lr.id !== rr.id || lr.operations.length !== rr.operations.length) {
      return `Request ${r} shape mismatch between ${leftLabel} and ${rightLabel}`;
    }
    for (let o = 0; o < lr.operations.length; o++) {
      const lo = lr.operations[o]!;
      const ro = rr.operations[o]!;
      if (lo.result.kind === "unsupported")
        return `Reference ${leftLabel} returned unsupported at request=${lr.id} op=${lo.id}`;
      if (
        lo.id === ro.id &&
        ro.result.kind === "unsupported" &&
        allowUnsupportedTarget &&
        typeof ro.result.reason === "string" &&
        ro.result.reason.trim()
      )
        continue;
      if (
        lo.id !== ro.id ||
        ro.result.kind === "unsupported" ||
        !isDeepStrictEqual(lo.result, ro.result)
      ) {
        return `Mismatch at request=${lr.id} op=${lo.id}: ${leftLabel}=${JSON.stringify(lo.result)} vs ${rightLabel}=${JSON.stringify(ro.result)}`;
      }
    }
  }
  return null;
}

export type WorkerCommand = { name: string; executable: string; args: string[]; cwd?: string };
/** Preserve worker error codes so capability and execution failures are distinguishable. */
export async function evaluateTarget<R extends TargetRequestResult>(
  worker: BundleWorker<R>,
  bundle: SemanticBundle,
): Promise<WorkerResponseFor<R>> {
  try {
    return { id: bundle.seed, ok: true, requests: await worker.evaluate(bundle) };
  } catch (error) {
    if (!(error instanceof WorkerFailure)) throw error;
    return { id: bundle.seed, ok: false, error: { code: error.code, message: error.message } };
  }
}

export type AotResult = { mode: "specialized" | "shared"; responses: WorkerResponse[] };

/** Compile a batch of policies once in each AOT mode and execute their sequential requests. */
export async function evaluateAotBatch(
  bundles: SemanticBundle[],
  command: WorkerCommand,
): Promise<AotResult[]> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`AOT batch exited ${code}: ${stderr}`));
      try {
        const results = JSON.parse(stdout) as AotResult[];
        if (
          results.length !== 2 ||
          !results.some((r) => r.mode === "specialized") ||
          !results.some((r) => r.mode === "shared")
        )
          throw new Error("Missing AOT mode");
        for (const result of results) {
          if (
            result.responses.length !== bundles.length ||
            result.responses.some((r, i) => r.id !== bundles[i]!.seed)
          )
            throw new Error(`Invalid AOT responses for ${result.mode}`);
        }
        resolvePromise(results);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(
      bundles.map((bundle) => JSON.stringify({ id: bundle.seed, bundle })).join("\n") + "\n",
    );
  });
}

export function validateTelemetry(requests: TargetRequestResult[], required: boolean) {
  for (const request of requests) {
    for (const { id, result, telemetry: t } of request.operations) {
      if (t === undefined && (!required || result.kind === "unsupported")) continue;
      if (
        !t ||
        !Array.isArray(t.sql) ||
        (!t.sql.length &&
          (t.paramCount !== 0 ||
            (t.explain !== undefined && (!Array.isArray(t.explain) || t.explain.length !== 0)))) ||
        !t.sql.every((s) => typeof s === "string" && s.trim()) ||
        !Number.isSafeInteger(t.paramCount) ||
        t.paramCount < 0
      )
        throw new Error("Invalid or missing telemetry for " + request.id + "/" + id);
    }
  }
}

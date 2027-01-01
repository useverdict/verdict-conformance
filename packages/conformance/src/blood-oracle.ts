import { loadBlood } from "./blood-release.js";
import type { BundleOperation, BundleRequest, SemanticBundle } from "@useverdict/oracle";
import type { Dialect } from "./sql-lexer.js";

type Abi = {
  memory: WebAssembly.Memory;
  __wasm_call_ctors(): void;
  verdict_protocol_version(): number;
  blood_alloc(size: number, alignment: number): number;
  blood_free(ptr: number, size: number): void;
  verdict_session_load(
    input: number,
    size: number,
    handle: number,
    out: number,
    capacity: number,
    length: number,
  ): number;
  verdict_session_compile(
    handle: bigint,
    input: number,
    size: number,
    out: number,
    capacity: number,
    length: number,
  ): number;
  verdict_session_describe(handle: bigint, out: number, capacity: number, length: number): number;
  verdict_session_free(handle: bigint): number;
};
export type FrontendRequest = {
  policyVd: string;
  profile?: string;
  dialect?: "postgres" | "sqlite";
  hostMode?: "" | "mapped" | "managed" | "test";
  ignoreDatabaseDirectives?: boolean;
  synthesizeUndeclaredFacts?: boolean;
};
export type FrontendResult =
  | { accepted: false; errorMessage: string }
  | { accepted: true; describe: Record<string, unknown> };
class LoadError extends Error {}
type Plan = { sql?: string; params: unknown[]; staticResult?: unknown };
const kinds = { "sql.exists": "sql.isAuthorized", "sql.enumerate": "sql.authorizedIds" };

/** One compiler per campaign. Keep only the current bundle's session and template cache. */
export class BloodOracle {
  private readonly abi: Abi;
  private handle = 0n;
  private current?: SemanticBundle;
  constructor(
    private readonly dialect: Dialect,
    path?: string,
    releasePath?: string,
  ) {
    const bytes = loadBlood(path, undefined, undefined, releasePath);
    this.abi = new WebAssembly.Instance(new WebAssembly.Module(bytes), {})
      .exports as unknown as Abi;
    this.abi.__wasm_call_ctors();
    if (this.abi.verdict_protocol_version() !== 1) throw new Error("Unsupported Blood protocol");
  }

  /** Load lazily so a bundle with only skipped operations costs no compilation. */
  forBundle(bundle: SemanticBundle) {
    return (request: BundleRequest, op: BundleOperation): Plan => {
      if (this.current !== bundle) {
        this.close();
        this.call({
          dialect: this.dialect === "pg" ? "postgres" : "sqlite",
          policyVd: bundle.renderedPolicyVd,
          profile: bundle.renderedPolicyVd.includes('@profile("general")')
            ? "general"
            : "authorization",
          tables: bundle.physicalTables.map(({ rows: _, ...table }) => table),
          contextPredicates: bundle.declarations.predicates
            .filter((p) => p.acceptContext)
            .map((p) => p.sourceName ?? p.name),
        });
        this.current = bundle;
      }
      const paired = op.kind === "sql.exists" && op.pairs;
      const column = (name: string) => 'c."' + name.replaceAll('"', '""') + '"';
      const sqlContext = {
        startParameter: 1,
        outerColumn: paired ? column(op.resourceColumn!) : "c.id",
        outerPhysicalType: "text",
        outerActorColumn: paired ? column(op.actorColumn!) : "c.actor_id",
        outerActorPhysicalType: "text",
      };
      const plan = this.call({
        requestId: request.id,
        runtimeBindings: request.runtimeBindings,
        contextFacts: request.contextFacts,
        operation: {
          ...op,
          // Bundle modes describe correlation. Blood uses mode for AOT specialization.
          mode: undefined,
          ...(op.kind === "sql.exists"
            ? { correlated: op.mode ? op.mode === "correlated" : op.correlated }
            : {}),
          kind: op.kind in kinds ? kinds[op.kind as keyof typeof kinds] : op.kind,
        },
        ...(op.kind.startsWith("sql.") ? { sqlContext } : {}),
      });
      if (typeof plan.sql !== "string" && !plan.staticResult)
        throw new Error("Blood returned no plan");
      return plan;
    };
  }

  checkFrontend(req: FrontendRequest): FrontendResult {
    this.close();
    try {
      this.call({
        dialect: this.dialect === "pg" ? "postgres" : "sqlite",
        profile: "",
        ...req,
        hostMode: req.hostMode || undefined,
      });
      const {
        id: _,
        ok: __,
        compileMicros: ___,
        ...describe
      } = this.call({}, true) as Plan & Record<string, unknown>;
      return { accepted: true, describe };
    } catch (error) {
      if (error instanceof LoadError) return { accepted: false, errorMessage: error.message };
      throw error;
    } finally {
      this.close();
    }
  }

  close() {
    if (this.handle) this.abi.verdict_session_free(this.handle);
    this.handle = 0n;
    this.current = undefined;
  }

  /** The ABI writes little-endian u64 slots. Recreate views after every call because memory can grow. */
  private call(request: object, describe = false): Plan {
    const e = this.abi;
    const input = Buffer.from(JSON.stringify(request));
    const allocate = (size: number) => {
      const ptr = e.blood_alloc(size, 16) >>> 0;
      if (!ptr) throw new Error("Blood allocation failed");
      return ptr;
    };
    const read = (ptr: number) => new DataView(e.memory.buffer).getBigUint64(ptr, true);
    const ptr = allocate(input.length);
    let slots = 0;
    try {
      slots = allocate(16);
      new Uint8Array(e.memory.buffer, ptr, input.length).set(input);
      let capacity = 1024;
      for (;;) {
        const allocated = capacity;
        const out = allocate(allocated);
        try {
          const status = describe
            ? e.verdict_session_describe(this.handle, out, capacity, slots + 8)
            : this.handle
              ? e.verdict_session_compile(this.handle, ptr, input.length, out, capacity, slots + 8)
              : e.verdict_session_load(ptr, input.length, slots, out, capacity, slots + 8);
          const size = Number(read(slots + 8));
          if (status === 1 && size > capacity && Number.isSafeInteger(size)) {
            capacity = size;
            continue;
          }
          if (size > capacity || status === 1) throw new Error("Invalid Blood response size");
          const result = JSON.parse(Buffer.from(e.memory.buffer, out, size).toString());
          if (status !== 0 || !result.ok)
            throw new (this.handle ? Error : LoadError)(
              "Blood " + (result.error?.code ?? status) + ": " + result.error?.message,
            );
          if (!this.handle) {
            this.handle = read(slots);
            if (!this.handle) throw new Error("Missing Blood session");
          }
          return result;
        } finally {
          e.blood_free(out, allocated);
        }
      }
    } finally {
      e.blood_free(ptr, input.length);
      if (slots) e.blood_free(slots, 16);
    }
  }
}

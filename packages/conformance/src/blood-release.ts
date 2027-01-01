import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

type Release = {
  version: string;
  archiveUrl: string;
  archiveSha256: string;
  wasmEntry: string;
  wasmSha256: string;
};

/** Resolve the compiler synchronously for both campaigns and direct Gates callers. */
export function loadBlood(
  path?: string,
  release?: Release,
  download = downloadArchive,
  releasePath?: string,
): Buffer {
  if (path !== undefined && releasePath !== undefined)
    throw new Error("Blood Wasm and release paths are mutually exclusive");
  const override = path ?? (releasePath === undefined ? process.env.VERDICT_BLOOD_WASM : undefined);
  const manifest =
    releasePath ?? (path === undefined ? process.env.VERDICT_BLOOD_RELEASE : undefined);
  if (override && manifest)
    throw new Error("Set only one of VERDICT_BLOOD_WASM and VERDICT_BLOOD_RELEASE");
  if (override) return readFileSync(override);
  const pinned: Release =
    manifest !== undefined
      ? readRelease(manifest)
      : (release ??
        JSON.parse(
          readFileSync(new URL("../fixtures/verdict-blood.json", import.meta.url), "utf8"),
        ));
  const root =
    process.env.VERDICT_CONFORMANCE_CACHE_DIR ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "verdict-conformance");
  const relative = join("blood", pinned.version, "verdict.wasm");
  const fallback = join(tmpdir(), "verdict-conformance");
  let bytes: Buffer | undefined;
  for (const base of new Set([root, fallback])) {
    const cache = join(base, relative);
    try {
      const cached = readFileSync(cache);
      if (sha256(cached) === pinned.wasmSha256) return cached;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && !unwritable(error)) throw error;
    }
    try {
      mkdirSync(dirname(cache), { recursive: true });
      accessSync(dirname(cache), constants.W_OK);
    } catch (error) {
      if (base === fallback || !unwritable(error)) throw error;
      continue;
    }
    if (!bytes) {
      const archive = download(pinned.archiveUrl);
      if (sha256(archive) !== pinned.archiveSha256)
        throw new Error("Blood archive SHA-256 mismatch");
      bytes = extract(gunzipSync(archive), pinned.wasmEntry);
      if (sha256(bytes) !== pinned.wasmSha256) throw new Error("Blood Wasm SHA-256 mismatch");
    }
    const temp = cache + ".tmp." + process.pid + "." + randomUUID();
    try {
      writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
      renameSync(temp, cache);
      return bytes;
    } catch (error) {
      rmSync(temp, { force: true });
      if (base === fallback || !unwritable(error)) throw error;
    }
  }
  throw new Error("No writable Blood cache");
}

/** Validate the cache key and both digests before accessing the cache or network. */
function readRelease(path: string): Release {
  const data: Partial<Release> | null = JSON.parse(readFileSync(path, "utf8"));
  function field(key: keyof Release) {
    const value = data?.[key];
    if (typeof value !== "string" || !value.trim()) throw new Error("Invalid Blood release " + key);
    return value;
  }
  const version = field("version");
  if (!/^[A-Za-z0-9._-]+$/.test(version) || version === "." || version === "..")
    throw new Error("Invalid Blood release version");
  function digest(key: "archiveSha256" | "wasmSha256") {
    const value = field(key);
    if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("Invalid Blood release " + key);
    return value.toLowerCase();
  }
  return {
    version,
    archiveUrl: field("archiveUrl"),
    archiveSha256: digest("archiveSha256"),
    wasmEntry: field("wasmEntry"),
    wasmSha256: digest("wasmSha256"),
  };
}

function unwritable(error: unknown) {
  return ["EACCES", "EPERM", "EROFS", "ENOTDIR"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );
}

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Run fetch in a separate event loop so a cold synchronous constructor can wait for it. */
function downloadArchive(url: string) {
  return execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    for (let attempt = 0; ; attempt++) {
      let bytes;
      try {
        const response = await fetch(process.argv[1], { signal: AbortSignal.timeout(20000) });
        if (response.ok) bytes = Buffer.from(await response.arrayBuffer());
        else if (response.status >= 500 && !attempt) continue;
        else throw new Error("Blood download HTTP " + response.status);
      } catch (error) {
        if (attempt || error.message.startsWith("Blood download HTTP")) throw error;
        continue;
      }
      process.stdout.write(bytes);
      break;
    }
  `,
      url,
    ],
    { maxBuffer: 16 * 1024 * 1024, timeout: 45000 },
  );
}

/** Read only the named regular file. Extended names apply to the next real header. */
function extract(tar: Buffer, entry: string) {
  let extendedName: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    const field = (start: number, length: number) =>
      header.toString("utf8", start, start + length).split("\0")[0];
    const name = field(0, 100);
    if (!name) break;
    const size = Number.parseInt(field(124, 12), 8);
    const start = offset + 512;
    if (!Number.isSafeInteger(size) || size < 0 || start + size > tar.length)
      throw new Error("Invalid Blood tar entry size");
    const data = tar.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
    const type = field(156, 1);
    if (type === "L") extendedName = data.toString().split("\0")[0];
    else if (type === "x") extendedName = paxPath(data) ?? extendedName;
    else if (type !== "g") {
      const prefix = field(345, 155);
      const path = extendedName ?? (prefix ? prefix + "/" + name : name);
      extendedName = undefined;
      if (path === entry && (type === "0" || !type)) return data;
    }
  }
  throw new Error("Missing Blood tar entry " + entry);
}

/** PAX record lengths count bytes, including the length field and final newline. */
function paxPath(data: Buffer) {
  for (let start = 0; start < data.length; ) {
    const space = data.indexOf(32, start);
    const end = start + Number(data.toString("ascii", start, space));
    if (
      space < 0 ||
      !Number.isSafeInteger(end) ||
      end <= space + 1 ||
      end > data.length ||
      data[end - 1] !== 10
    )
      throw new Error("Invalid Blood PAX record");
    const record = data.toString("utf8", space + 1, end - 1);
    if (record.startsWith("path=")) return record.slice(5);
    start = end;
  }
}

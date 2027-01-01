import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function stripLeanCommentsAndStrings(source) {
  let out = "";
  let i = 0;
  let blockDepth = 0;
  let inString = false;
  while (i < source.length) {
    if (!inString && source[i] === "/" && source[i + 1] === "-") {
      blockDepth += 1;
      i += 2;
      continue;
    }
    if (blockDepth > 0) {
      if (source[i] === "-" && source[i + 1] === "/") {
        blockDepth -= 1;
        i += 2;
        continue;
      }
      out += source[i] === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }
    if (!inString && source[i] === "-" && source[i + 1] === "-") {
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (source[i] === '"') {
      inString = !inString;
      out += " ";
      i += 1;
      continue;
    }
    if (inString) {
      if (source[i] === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      out += source[i] === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }
    out += source[i];
    i += 1;
  }
  return out;
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if ([".lake", "node_modules", "dist", "build"].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() ? [path] : [];
  });
}
const errors = [];
for (const file of files("lean").filter((path) => path.endsWith(".lean"))) {
  const source = stripLeanCommentsAndStrings(readFileSync(file, "utf8"));
  if (/\b(?:sorry|admit)\b|\baxiom\s+[\w-￿]/.test(source))
    errors.push(`${file}: forbidden Lean declaration or placeholder`);
}
const forbidden = ["engine", "language", "postgres", "sqlite", "verdict", "runtime", "cli"].map(
  (name) => `@useverdict/${name}`,
);
forbidden.push("verdict-conformance-souffle");
for (const pkg of ["oracle", "conformance"]) {
  const manifest = JSON.parse(readFileSync("packages/" + pkg + "/package.json", "utf8"));
  if (manifest.license !== "Apache-2.0" || manifest.publishConfig?.access !== "public")
    errors.push(pkg + " must be public Apache-2.0");
  if (
    Object.keys(manifest.dependencies ?? {}).length ||
    Object.keys(manifest.optionalDependencies ?? {}).length
  )
    errors.push(pkg + " has unexpected runtime or optional dependencies");
  const peers = Object.entries(manifest.peerDependencies ?? {});
  if (
    pkg === "oracle"
      ? peers.length !== 0
      : peers.length !== 1 ||
        peers[0][0] !== "@useverdict/oracle" ||
        peers[0][1] !==
          "^" + JSON.parse(readFileSync("packages/oracle/package.json", "utf8")).version ||
        manifest.devDependencies?.["@useverdict/oracle"] !== "workspace:*"
  )
    errors.push(pkg + " has unexpected peer dependencies");
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const name of forbidden)
      if (Object.hasOwn(manifest[field] ?? {}, name)) errors.push(`Forbidden dependency: ${name}`);
  }
  for (const file of files("packages/" + pkg + "/src")) {
    const source = readFileSync(file, "utf8");
    for (const name of forbidden)
      if (source.includes(name)) errors.push(`${file}: forbidden reference ${name}`);
  }
}
if (errors.length) throw new Error(errors.join("\n"));
console.log("Invariants verified.");

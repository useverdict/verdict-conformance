import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const oracleDir = join(root, "packages", "oracle");
const conformanceDir = join(root, "packages", "conformance");
const temp = mkdtempSync(join(tmpdir(), "verdict-oracle-consumer-"));
const run = (cmd, args, cwd = temp) => execFileSync(cmd, args, { cwd, stdio: "inherit" });

try {
  run("pnpm", ["pack", "--pack-destination", temp], oracleDir);
  const tarballName = readdirSync(temp).find(
    (file) => file.startsWith("useverdict-oracle-") && file.endsWith(".tgz"),
  );
  if (!tarballName) {
    throw new Error("Expected packed tarball for @useverdict/oracle");
  }
  const tarball = join(temp, tarballName);

  const packedManifest = execFileSync("tar", ["-xOf", tarball, "package/package.json"], {
    encoding: "utf8",
  });
  if (packedManifest.includes('"workspace:')) {
    throw new Error("Packed package/package.json must not contain workspace: specifiers");
  }

  run("pnpm", ["pack", "--pack-destination", temp], conformanceDir);
  const conformance = join(
    temp,
    readdirSync(temp).find(
      (file) => file.startsWith("useverdict-conformance-") && file.endsWith(".tgz"),
    ),
  );
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOf", conformance, "package/package.json"], { encoding: "utf8" }),
  );
  if (manifest.dependencies !== undefined || JSON.stringify(manifest).includes("workspace:"))
    throw new Error("Expected no runtime dependencies or workspace specifiers");
  if (
    manifest.peerDependencies?.["@useverdict/oracle"] !==
    "^" + JSON.parse(packedManifest).version
  )
    throw new Error("Unexpected packed oracle peer range");
  writeFileSync(
    join(temp, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        "@useverdict/oracle": "file:" + tarball,
        "@useverdict/conformance": "file:" + conformance,
      },
    }),
  );

  run("pnpm", ["install", "--ignore-scripts", "--no-frozen-lockfile"]);

  const consumerFile = join(temp, "consumer.mts");
  writeFileSync(
    consumerFile,
    [
      'import { generateBundle } from "@useverdict/conformance";',
      "void generateBundle;",
      'import * as oracle from "@useverdict/oracle";',
      "",
      "const evaluate = oracle.evaluateBundle;",
      "type SemanticBundle = oracle.SemanticBundle;",
      "void evaluate;",
      "export type { SemanticBundle };",
      "",
    ].join("\n"),
  );
  run(
    "pnpm",
    [
      "exec",
      "tsc",
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--target",
      "es2022",
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      consumerFile,
    ],
    root,
  );

  writeFileSync(
    join(temp, "smoke.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { spawnSync } from "node:child_process";',
      'import { join } from "node:path";',
      'import { evaluateBundle } from "@useverdict/oracle";',
      "",
      'const nodeA = { kind: "identity", entityType: "Node", id: "a" };',
      'const nodeB = { kind: "identity", entityType: "Node", id: "b" };',
      "const bundle = {",
      "  version: 1,",
      '  seed: "smoke",',
      '  level: "deductive",',
      '  capabilities: ["core-deductive"],',
      "  declarations: {",
      '    entities: ["Node"],',
      "    predicates: [",
      '      { name: "edge", argTypes: ["Node", "Node"], kind: "fact" },',
      '      { name: "reach", argTypes: ["Node", "Node"], kind: "derived" },',
      "    ],",
      "    globals: [],",
      "    tables: [],",
      "  },",
      "  rules: {",
      "    helpers: [",
      "      {",
      '        id: "reach-base",',
      "        head: {",
      '          predicate: "reach",',
      "          terms: [",
      '            { kind: "var", name: "x", typeName: "Node" },',
      '            { kind: "var", name: "y", typeName: "Node" },',
      "          ],",
      "        },",
      "        body: {",
      '          kind: "atom",',
      '          predicate: "edge",',
      "          terms: [",
      '            { kind: "var", name: "x", typeName: "Node" },',
      '            { kind: "var", name: "y", typeName: "Node" },',
      "          ],",
      "        },",
      "      },",
      "    ],",
      "    allows: [],",
      "    denies: [],",
      "  },",
      '  renderedPolicyVd: "",',
      '  groundFacts: [{ predicate: "edge", terms: [nodeA, nodeB] }],',
      "  physicalTables: [],",
      "  requests: [",
      "    {",
      '      id: "req-1",',
      "      runtimeBindings: {},",
      "      contextFacts: [],",
      "      operations: [",
      "        {",
      '          id: "op-1",',
      '          kind: "query",',
      '          predicate: "reach",',
      '          args: [{ bound: nodeA }, { free: "y", typeName: "Node" }],',
      "        },",
      "      ],",
      "    },",
      "  ],",
      "};",
      "",
      "const expected = [",
      "  {",
      '    id: "req-1",',
      "    operations: [",
      "      {",
      '        id: "op-1",',
      '        result: { kind: "tuples", tuples: [[nodeB]] },',
      "      },",
      "    ],",
      "  },",
      "];",
      "",
      "assert.deepEqual(evaluateBundle(bundle), expected);",
      "",
      'const bin = join(process.cwd(), "node_modules", ".bin", "verdict-oracle");',
      'const child = spawnSync(bin, ["--stdio"], {',
      '  input: JSON.stringify({ id: "smoke-1", bundle }) + "\\n",',
      '  encoding: "utf8",',
      "});",
      "assert.equal(child.status, 0, child.stderr);",
      "const response = JSON.parse(child.stdout.trim());",
      'assert.equal(response.id, "smoke-1");',
      "assert.equal(response.ok, true);",
      "assert.deepEqual(response.requests, expected);",
      "",
    ].join("\n"),
  );
  run(process.execPath, ["smoke.mjs"]);

  const cli = join(temp, "node_modules", ".bin", "verdict-conformance");
  const oracle = join(temp, "node_modules", ".bin", "verdict-oracle");
  run(cli, ["--help"]);
  const negative = join(temp, "negative.mjs");
  writeFileSync(
    negative,
    'import { createInterface } from "node:readline"; createInterface({ input: process.stdin }).on("line", line => { const request = JSON.parse(line); if (request.id !== "untyped-table-arg-panic") throw new Error("Unexpected fixture"); console.log(JSON.stringify({ id: request.id, ok: true, rejected: true })); });\n',
  );
  run(cli, [
    "reproducers",
    "--suite",
    "go",
    "--worker",
    oracle + " --stdio",
    "--negative-worker",
    process.execPath + " " + negative,
  ]);
  run(cli, ["reproducers", "--suite", "ts", "--worker", oracle + " --stdio"]);
  console.log("Verified packed consumers: oracle and conformance");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

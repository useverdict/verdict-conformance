import { readFileSync, readdirSync } from "node:fs";
import { validateSemanticBundle } from "@useverdict/oracle";
import type { SemanticBundle } from "@useverdict/oracle";
import type { Dialect } from "./shape.js";
import { parseScenarioPolicy } from "./scenario-policy.js";
export { parseScenarioPolicy };

export function scenarios(dialect: Dialect): SemanticBundle[] {
  const root = new URL("../scenarios/", import.meta.url);
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((seed) => {
      const dir = new URL(seed + "/", root);
      const data = JSON.parse(readFileSync(new URL("scenario.json", dir), "utf8"));
      const policy = readFileSync(
        new URL(dialect === "pg" ? "policy.vd" : "policy.sqlite.vd", dir),
        "utf8",
      );
      if (dialect === "sqlite")
        for (const table of data.physicalTables)
          for (const column of table.columns) {
            if (column.sqlType === "uuid") column.sqlType = "text";
            if (column.sqlType === "bigint") column.sqlType = "integer";
          }
      const bundle = parseScenarioPolicy(policy, {
        seed,
        physicalTables: data.physicalTables,
        requests: data.requests,
      });
      if (bundle.capabilities[0] !== "core-mapped-" + dialect)
        throw Error("Wrong dialect for " + seed);
      validateSemanticBundle(bundle);
      return bundle;
    });
}

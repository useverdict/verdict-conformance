import { evaluateBundle } from "@useverdict/oracle";
import type {
  SemanticBundle,
  BundleOperation,
  GroundValue,
  RequestResult,
} from "@useverdict/oracle";
import { parseScenarioPolicy } from "./scenario-policy.js";
import { BundleWorker, evaluateTarget } from "./worker.js";
import type { WorkerCommand, TargetRequestResult } from "./worker.js";
import { compareCampaignResults } from "./level1.js";
import { sumActualRows } from "./explain.js";

type Table = SemanticBundle["physicalTables"][number];
const identity = (entityType: string, id: string): GroundValue => ({
  kind: "identity",
  entityType,
  id,
});
const user = (id: string) => identity("User", id);
const folder = (id: string) => identity("Folder", id);
const group = (id: string) => identity("Group", id);
const item = (id: string) => identity("Item", id);
const doc = (id: string) => identity("Document", id);
const team = (id: string) => identity("Team", id);

export function table(tableName: string, names: string[], data: GroundValue[][]): Table {
  return {
    tableName,
    columns: names.map((name) => ({ name, sqlType: "text", nullable: false })),
    indexes: names.map((column) => ({
      name: tableName + "_" + column + "_idx",
      method: "btree",
      columns: [column],
    })),
    rows: data.map((values) => Object.fromEntries(names.map((name, i) => [name, values[i]]))),
  };
}

function workload(
  seed: string,
  physicalTables: Table[],
  rules: string,
  operations: BundleOperation[],
  results: RequestResult["operations"][number]["result"][],
) {
  const request = { id: "request", contextFacts: [], runtimeBindings: {}, operations };
  const bundle = parseScenarioPolicy(
    ['@database("postgres")', ...tableDeclarations(physicalTables), rules].join("\n"),
    {
      seed,
      physicalTables,
      requests: [request],
    },
  );
  const expected: RequestResult[] = [
    {
      id: request.id,
      operations: operations.map(({ id }, i) => ({ id, result: results[i] })),
    },
  ];
  return { bundle, expected };
}

export function tableDeclarations(physicalTables: Table[]) {
  return physicalTables.map((t) => {
    const columns = t.columns.map((c) => c.name + ':"text"');
    const types = t.columns.map((c) => {
      const value = t.rows[0][c.name];
      if (value?.kind !== "identity") throw new Error("Expected identity");
      return value.entityType;
    });
    return `@table("${t.tableName}", ${columns.join(", ")}) declare ${t.tableName}(${types.join(",")});`;
  });
}

function checks(actor: GroundValue, resources: GroundValue[]): BundleOperation[] {
  return resources.map((resource, i) => ({
    kind: "authorize",
    id: "check_" + i,
    actor,
    action: "read",
    resource,
  }));
}

export function generateFanoutBundles(rows = 5000): SemanticBundle[] {
  return generateFanoutWorkloads(rows).map(({ bundle }) => bundle);
}

export function generateFanoutWorkloads(rows = 5000) {
  if (!Number.isSafeInteger(rows) || rows < 5)
    throw new Error("rows must be an integer of at least 5");
  const range = Array.from({ length: rows }, (_, i) => i);
  const actor = user("reader");
  const folders = [
    folder("root"),
    folder("small"),
    folder("small-a"),
    folder("small-b"),
    ...range.slice(4).map((i) => folder("f" + i)),
  ];
  const parents = table(
    "parents",
    ["child", "parent"],
    folders
      .slice(1)
      .map((child, i) => [
        child,
        folders[i === 0 ? 0 : i < 3 ? 1 : i === 3 ? 0 : Math.floor((i - 4) / 2) + 4],
      ]),
  );
  const folderRules = `visible(u,f) if grants(u,f);
  visible(u,f) if parents(f,p) and visible(u,p);
  allow(u,"read",f) if visible(u,f);`;
  const grants = (u: GroundValue, f: GroundValue) => table("grants", ["actor", "folder"], [[u, f]]);
  const admin = user("admin");
  const popular = group("all_hands");
  const eng = group("eng");
  const members = range.slice(1).map((i) => [user("member" + i), popular]);
  const people = [actor, ...range.slice(1).map((i) => user("member" + i))];
  const items = [
    item("direct"),
    item("team"),
    item("private"),
    item("parent"),
    ...range.slice(4).map((i) => item("i" + i)),
  ];
  const engineering = team("engineering");
  const yes = { kind: "boolean", value: true } as const;
  const no = { kind: "boolean", value: false } as const;
  return [
    workload(
      "folder-admin-point-check",
      [parents, grants(admin, folders[0])],
      folderRules,
      checks(admin, [folders.at(-1)!, folder("orphan")]),
      [yes, no],
    ),
    workload(
      "folder-small-enumerate",
      [parents, grants(actor, folders[1])],
      folderRules,
      [{ id: "subtree", kind: "enumerate", actor, action: "read", resourceType: "Folder" }],
      [{ kind: "values", values: folders.slice(1, 4) }],
    ),
    workload(
      "group-popular-doc-point-check",
      [
        table("group_members", ["actor", "team"], [[actor, eng], ...members]),
        table("group_links", ["child", "parent"], [[eng, popular]]),
        table("doc_shares", ["team", "document"], [[popular, doc("handbook")]]),
      ],
      `member(u,g) if group_members(u,g);
    member(u,g) if member(u,h) and group_links(h,g);
    allow(u,"read",d) if member(u,g) and doc_shares(g,d);`,
      checks(actor, [doc("handbook"), doc("secret")]),
      [yes, no],
    ),
    workload(
      "multi-branch-lineage-point-check",
      [
        table(
          "active_users",
          ["actor"],
          people.map((u) => [u]),
        ),
        table("suspended_users", ["actor"], [[people[1]]]),
        table(
          "items",
          ["item"],
          items.map((i) => [i]),
        ),
        table(
          "item_lineage",
          ["child", "parent"],
          [[items[1], items[3]], ...items.slice(4).map((i) => [i, items[2]])],
        ),
        table("item_shares", ["actor", "item"], [[actor, items[0]]]),
        table("team_roles", ["actor", "team"], [[actor, engineering]]),
        table("team_shares", ["team", "item"], [[engineering, items[3]]]),
      ],
      `shared(u,i) if item_shares(u,i);
    shared(u,i) if team_roles(u,t) and team_shares(t,i);
    shared(u,i) if shared(u,p) and item_lineage(i,p);
    allow(u,"read",i) if shared(u,i) and active_users(u) and items(i);
    deny(u,"read",i) if suspended_users(u) and shared(u,i);`,
      checks(actor, items.slice(0, 3)),
      [yes, yes, no],
    ),
  ];
}

export async function runFanout({
  workers,
  rows = 5000,
  maxActualRows = 50,
}: {
  workers: WorkerCommand[];
  rows?: number;
  maxActualRows?: number;
}) {
  if (!workers.length) throw new Error("At least one worker is required");
  if (!Number.isSafeInteger(maxActualRows) || maxActualRows < 0)
    throw new Error("Invalid maxActualRows");
  const workloads = generateFanoutWorkloads(rows).map(({ bundle, expected }) => ({
    bundle,
    expected: rows <= 100 ? evaluateBundle(bundle) : expected,
  }));
  const issues: string[] = [];
  const actualRows: Record<string, number> = Object.create(null);
  for (const command of workers) {
    const worker = new BundleWorker<TargetRequestResult>(
      command.executable,
      command.args,
      command.name,
      command.cwd,
      true,
    );
    try {
      for (const { bundle, expected } of workloads) {
        const key = command.name + "/" + bundle.seed;
        const response = await evaluateTarget(worker, bundle);
        if (!response.ok) {
          issues.push(key + " " + response.error.message);
          continue;
        }
        const mismatch = compareCampaignResults(bundle, expected, command.name, response.requests);
        if (mismatch) issues.push(key + " " + mismatch);
        for (const request of response.requests)
          for (const op of request.operations) {
            const id = key + "/" + request.id + "/" + op.id;
            try {
              const count = sumActualRows(op.telemetry?.explain);
              actualRows[id] = count;
              if (count > maxActualRows)
                issues.push(id + " actual-rows " + count + " > " + maxActualRows);
            } catch (error) {
              issues.push(id + " " + String(error));
            }
          }
      }
    } finally {
      await worker.close();
    }
  }
  return { rows, maxActualRows, actualRows, issues, fatal: issues.length > 0 };
}

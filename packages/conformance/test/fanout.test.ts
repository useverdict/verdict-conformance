import { expect, test } from "vitest";
import { evaluateBundle } from "@useverdict/oracle";
import * as api from "../src/index.js";

test("counts rows across analyzed plans and rejects missing counters", () => {
  const plan = [
    {
      Plan: {
        "Actual Rows": 1,
        Plans: [{ "Actual Rows": 20 }, { "Actual Rows": 30, Plans: [{ "Actual Rows": 0 }] }],
      },
    },
  ];
  expect(api.sumActualRows(plan)).toBe(51);
  expect(() => api.sumActualRows([{ Plan: {} }])).toThrow();
});

test("fanout workloads have indexed data and exact oracle decisions", () => {
  const workloads = api.generateFanoutWorkloads(30);
  const bundles = workloads.map(({ bundle }) => bundle);
  expect(bundles.map((b) => b.seed)).toEqual([
    "folder-admin-point-check",
    "folder-small-enumerate",
    "group-popular-doc-point-check",
    "multi-branch-lineage-point-check",
  ]);
  for (const b of bundles) expect(b.physicalTables.every((t) => t.indexes?.length)).toBe(true);
  for (const { bundle, expected } of workloads) {
    expect(expected).toStrictEqual(evaluateBundle(bundle));
  }
});

test("generates all default fanout workloads and expected results in under two seconds", () => {
  const start = performance.now();
  const workloads = api.generateFanoutWorkloads();
  expect(performance.now() - start).toBeLessThan(2000);
  expect(workloads).toHaveLength(4);
  for (const { expected } of workloads) expect(expected).toHaveLength(1);
});

test("fanout enforces each operation's row budget and oracle result", async () => {
  const worker = (rows: number, wrong = false) => ({
    name: "test",
    executable: process.execPath,
    args: [
      "-e",
      `
    const {evaluateBundle}=require("@useverdict/oracle");
    const {createInterface}=require("node:readline");
    createInterface({input:process.stdin}).on("line",line=>{
      const {id,bundle}=JSON.parse(line);
      const requests=evaluateBundle(bundle);
      for(const op of requests[0].operations) op.telemetry={sql:["SELECT 1"],paramCount:0,explain:[{Plan:{"Actual Rows":${rows}}}]};
      if(${wrong}) requests[0].operations[0].result={kind:"boolean",value:false};
      console.log(JSON.stringify({id,ok:true,requests}));
    });`,
    ],
  });
  const result = await api.runFanout({ workers: [worker(50)], rows: 8 });
  expect(result.issues).toEqual([]);
  expect(Object.keys(result.actualRows)).toHaveLength(8);
  expect((await api.runFanout({ workers: [worker(51)], rows: 8 })).issues).toHaveLength(8);
  expect((await api.runFanout({ workers: [worker(1, true)], rows: 8 })).fatal).toBe(true);
});

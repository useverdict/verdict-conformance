import { expect, test } from "vitest";
import { evaluateBundle, projectTables, validateSemanticBundle } from "@useverdict/oracle";
import * as api from "../src/index.js";

test.each(["pg", "sqlite"] as const)("all proof workloads on %s", (dialect) => {
  for (const level of [1, 2] as const) {
    const bundles = api.generateProveFanoutBundles({ level, dialect });
    expect(bundles.map((b) => b.seed)).toEqual(["diamond", "cycle-16", "cycle-96", "mutual"]);
    for (const bundle of bundles) {
      validateSemanticBundle(bundle);
      expect(bundle.renderedPolicyVd).toContain(dialect === "pg" ? "postgres" : "sqlite");
      const facts = level === 1 ? bundle.groundFacts : projectTables(bundle);
      if (level === 1) expect(bundle.physicalTables).toEqual([]);
      else {
        expect(bundle.groundFacts).toEqual([]);
        expect(bundle.physicalTables.map((t) => t.indexes?.map((i) => i.columns))).toEqual([
          [["actor"]],
          [["src"], ["dst"]],
          [["src"], ["dst"]],
        ]);
      }
      const edges = facts.filter((f) => f.predicate === "edge");
      if (bundle.seed.startsWith("cycle")) {
        expect(edges).toHaveLength(Number(bundle.seed.slice(6)) + 1 + 1024);
      } else {
        expect(edges).toHaveLength(48);
        const paths = new Map([["start", 1]]);
        for (const layer of [
          ...Array.from({ length: 12 }, (_, i) => [i + "a", i + "b"]),
          ["end"],
        ]) {
          for (const vertex of layer)
            paths.set(
              vertex,
              edges
                .filter((f) => f.terms[1].id === vertex)
                .reduce((sum, f) => sum + (paths.get(f.terms[0].id) ?? 0), 0),
            );
        }
        expect(paths.get("end")).toBe(4096);
      }
      const request = bundle.requests[0];
      if (bundle.seed.startsWith("cycle")) {
        const size = Number(bundle.seed.slice(6));
        expect(edges.map((f) => f.terms.map((t) => t.id))).toContainEqual(["c" + size, "c3"]);
        expect(edges.filter((f) => f.terms[0].id === "other")).toHaveLength(1024);
        expect(request.operations[0].terms[1].id).toBe("c" + size);
        continue;
      }
      const operations = request.operations.map((o) =>
        o.id === "denied"
          ? {
              id: "denied",
              kind: "authorize",
              actor: o.terms[0],
              action: "read",
              resource: o.terms[2],
            }
          : o,
      );
      if (bundle.seed === "diamond") {
        const allowOnly = { ...bundle, rules: { ...bundle.rules, denies: [] } };
        expect(
          evaluateBundle({ ...allowOnly, requests: [{ ...request, operations }] })[0].operations.at(
            -1,
          )?.result,
        ).toEqual({ kind: "boolean", value: true });
      }
      const results = evaluateBundle({ ...bundle, requests: [{ ...request, operations }] })[0]
        .operations;
      for (const { id, result } of results)
        expect(result).toEqual({ kind: "boolean", value: !["miss", "denied"].includes(id) });
      if (bundle.seed === "diamond")
        expect(request.operations.map((o) => o.id)).toEqual([
          "diamond",
          "miss",
          "lineage",
          "direct",
          "denied",
        ]);
    }
  }
});

// Follow one branch of the diamond and use the shortest path through each chain.
function worker(fail = false) {
  return {
    name: "sdk",
    executable: process.execPath,
    args: [
      "-e",
      `
 const user=id=>({kind:"identity",entityType:"User",id});
 const fact=(predicate,...ids)=>({predicate,terms:ids.map(user)});
 require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
 const {id,bundle}=JSON.parse(line);
 const operations=bundle.requests[0].operations.map(goal=>{
 const name=goal.id;
 const value=!["miss","denied"].includes(name);
 const steps=[];
 if(name==="direct") steps.push(fact("share","start","direct"),fact("lineage","start","direct"));
 else if(value){
 const cycle=name.startsWith("cycle");
 const path=cycle?Array.from({length:Number(name.slice(6))+1},(_,i)=>"c"+i):
 ["start",...Array.from({length:12},(_,i)=>i+"a"),"end"];
 steps.push(fact("origin",path[0]));
 for(let i=1;i<path.length;i++) steps.push(fact("edge",path[i-1],path[i]),fact("reach",path[0],path[i]));
 if(name==="mutual") steps.push(fact("mirror","start","end"));
 if(name==="lineage") steps.push(fact("share","end","doc"),fact("lineage","start","doc"));
 }
 const result={kind:"proof",value,steps};
 const telemetry={sql:["SELECT 1"],paramCount:0,explain:[{Plan:{"Actual Rows":1,Plans:[{"Actual Rows":4999}]}}]};
 if(FAIL){
 if(name==="direct"||name==="cycle-96") steps.push(steps[0]);
 if(name==="lineage") steps[0]=fact("origin","other");
 if(name==="denied") result.value=true;
 if(name==="miss") delete telemetry.explain;
 if(name==="diamond") telemetry.explain[0].Plan["Actual Rows"]=2;
 }
 return {id:name,result,telemetry};
 });
 console.log(JSON.stringify({id,ok:true,requests:[{id:"request",operations}]}));
 });
 `.replace("FAIL", String(fail)),
    ],
  };
}

test("validates all certificates and counts nested rows per operation", async () => {
  const result = await api.runProveFanout({ workers: [worker()] });
  expect(result.issues).toEqual([]);
  expect(result.level).toBe(2);
  expect(Object.values(result.steps)).toEqual([27, 0, 29, 2, 0, 33, 193, 28]);
  expect(Object.values(result.actualRows)).toEqual(Array(8).fill(5000));
}, 60000);

test("rejects oversized valid proofs, invalid decisions and missing or excessive plans", async () => {
  const result = await api.runProveFanout({
    workers: [worker(true)],
    level: 1,
    distractorEdges: 100,
  });
  expect(result.fatal).toBe(true);
  expect(result.issues).toEqual(
    [
      "diamond actual-rows 5001 > 5000",
      "miss Error: Expected analyzed PostgreSQL plans",
      "lineage invalid witness",
      "direct steps 3 > 2",
      "denied invalid witness",
      "cycle-96 steps 194 > 193",
    ].map((message) => expect.stringContaining(message)),
  );
}, 60000);

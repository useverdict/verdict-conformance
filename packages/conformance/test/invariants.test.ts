import { expect, test } from "vitest";
import { resolve } from "node:path";
import { generateInvariantCases, runInvariants, renderPolicyVd } from "../src/index.js";
import { parseScenarioPolicy } from "../src/scenario-policy.js";
import { holdsDataInvariants } from "@useverdict/oracle";

const oracle = resolve(import.meta.dirname, "../../oracle/dist/cli.js");
test.each(["pg", "sqlite"] as const)(
  "oracle accepts both regimes across deductive and %s sessions",
  async (dialect) => {
    const report = await runInvariants({
      workers: [{ name: "oracle", executable: process.execPath, args: [oracle, "--stdio"] }],
      seeds: 2,
      dialect,
      strict: true,
    });
    expect(report.failures).toEqual([]);
    expect(report.passed).toBe(18);
  },
);
test("round trips declarations and distinguishes every stale showcase", () => {
  const cases = generateInvariantCases({ level: 2, seeds: 0 });
  expect(cases.map((b) => b.requests.map((r) => holdsDataInvariants(b, r)))).toEqual([
    [true, true],
    [false, false],
    [false, false],
    [false, false],
    [false, false],
  ]);
  const bundle = cases[0]!;
  const parsed = parseScenarioPolicy(renderPolicyVd(bundle), bundle);
  expect(parsed.dataInvariants).toEqual(bundle.dataInvariants);
});

function mock(mode: string) {
  const source = `
 import {evaluateWithProofs} from ${JSON.stringify(resolve(import.meta.dirname, "../../oracle/dist/index.js"))};
 import {createInterface} from "node:readline";
 for await(const line of createInterface({input:process.stdin})){
 const {id,bundle}=JSON.parse(line);
 const requests=evaluateWithProofs(bundle);
 const mode=${JSON.stringify(mode)};
 const stale=!bundle.seed.endsWith("valid");
 if(mode==="crash"&&stale){console.log(JSON.stringify({id,ok:false,error:{code:"crash",message:"failed"}}));continue;}
 for(const request of requests){
 const op=id=>request.operations.find(o=>o.id===id);
 if(mode==="leak"){
   if(request.id==="empty"&&op("visible")&&requests[0].id==="active"&&bundle.requests[0].contextFacts.length&&bundle.dataInvariants.some(i=>i.id==="current"))op("visible").result={kind:"tuples",tuples:[[{kind:"identity",entityType:"User",id:"owner"}]]};
   continue;
 }
 const cite=id=>{const {rule,label,rationale}=bundle.dataInvariants.find(i=>i.id===id);return {id,rule,label,rationale}};
 const proof=(id,ids,steps=[])=>op(id).result={kind:"proof",value:true,steps,assumptions:ids.map(cite)};
 const actor=bundle.requests[0].operations[0].actor;
 const owner={kind:"identity",entityType:"User",id:"owner"};
 const fact=(predicate,term,assumedBy)=>({predicate,terms:[term],assumedBy});
 if(!stale){
 proof("chain",["grant_role","role_access"],[fact("grant",actor),fact("role",actor,"grant_role"),fact("access",actor,"role_access"),fact("eligible",actor)]);
 proof("join",["single"]);
 proof("constant",["fixed"]);
 proof("authorization",["separate"]);
 if(request.id==="active")proof("context",["current"],[fact("owner",owner),fact("member",owner,"current"),fact("visible",owner)]);
 if(mode==="forged")op("chain").result.steps[1].assumedBy="missing";
 if(mode==="unsound")op("chain").result.steps.splice(0,1);
 if(mode==="inactive"&&request.id==="empty")proof("context",["current"]);

 }else{
 op("decision").result.value=!op("decision").result.value;
 if(mode==="bad-type")op("list").result={kind:"values",values:[{kind:"string",value:"wrong"}]};
 }
 if(mode==="skip")for(const entry of request.operations)if(entry.result.kind==="proof")entry.result={kind:"unsupported",reason:"prove-unsupported"};
 }
 console.log(JSON.stringify({id,ok:true,requests}));
 }`;
  return { name: mode, executable: process.execPath, args: ["--input-type=module", "-e", source] };
}
test.each(["sound", "forged", "unsound", "inactive", "leak", "bad-type", "crash", "skip"])(
  "guarded worker %s",
  async (mode) => {
    const report = await runInvariants({ workers: [mock(mode)], level: 1, seeds: 0 });
    expect(report.failures.length).toBe(
      ["sound", "skip"].includes(mode) ? 0 : ["bad-type", "crash"].includes(mode) ? 4 : 1,
    );
    if (mode === "skip")
      expect(
        (await runInvariants({ workers: [mock(mode)], level: 1, seeds: 0, strict: true })).fatal,
      ).toBe(true);
  },
);

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { validateSemanticBundle } from "@useverdict/oracle";
test("a minimized cache leak retains both contexts and a replayable policy", async () => {
  const outDir = mkdtempSync(resolve(tmpdir(), "invariants-"));
  try {
    const report = await runInvariants({ workers: [mock("leak")], seeds: 0, level: 1, outDir });
    const { bundle } = JSON.parse(readFileSync(report.failures[0]!.path!, "utf8"));
    validateSemanticBundle(bundle);
    expect(bundle.requests.map((r) => r.contextFacts.length)).toEqual([1, 0]);
    expect(bundle.renderedPolicyVd).toContain("@data_invariant");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

import { BloodOracle } from "../src/blood-oracle.js";
import { renderInvariantRule } from "../src/render-vd.js";
test.each(["_name2", "42", "-42", "001", "1a", "a b", "é", "a\\b", "a\n\t", "a\u0001"])(
  "canonical identity IDs match Blood for %j",
  (id) => {
    const bundle = generateInvariantCases({ seeds: 0, level: 2 })[0]!;
    const inv = bundle.dataInvariants!.find((i) => i.id === "current")!;
    const cmp = inv.conclusion[0]!;
    if (cmp.kind !== "cmp" || cmp.right.kind !== "const" || cmp.right.value.kind !== "identity")
      throw Error("Expected identity equality");
    cmp.right.value.id = id;
    const result = new BloodOracle("pg").checkFrontend({ policyVd: renderPolicyVd(bundle) });
    if (!result.accepted) throw Error(result.errorMessage);
    const entries = result.describe.dataInvariants as { id: string; rule: string }[];
    expect(entries.find((entry) => entry.id === inv.id)?.rule).toBe(renderInvariantRule(inv));
  },
);
test.each(["pg", "sqlite"] as const)(
  "Blood %s describes the exact assumption metadata for generated sessions",
  (dialect) => {
    const oracle = new BloodOracle(dialect);
    for (const bundle of generateInvariantCases({ seeds: 1, dialect })) {
      const result = oracle.checkFrontend({ policyVd: bundle.renderedPolicyVd });
      if (!result.accepted) throw Error(result.errorMessage);
      const entries = result.describe.dataInvariants as {
        id: string;
        label?: string;
        rule: string;
        rationale?: string;
      }[];
      const metadata = ({ id, label, rule, rationale }: (typeof entries)[number]) =>
        JSON.stringify({ id, label, rule, rationale });
      expect(entries.map(metadata)).toEqual(bundle.dataInvariants!.map(metadata));
    }
  },
);

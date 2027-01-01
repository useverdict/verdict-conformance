import { expect, test } from "vitest";
import { runFrontend } from "../src/frontend.js";

test("current workers must include data invariants even when empty", async () => {
  const result = await runFrontend({
    seeds: 0,
    oracle: {
      checkFrontend: () => ({ accepted: true, describe: { dataInvariants: [] } }),
      close() {},
    },
    workers: ["omitted", "populated"].map((name) => ({
      name,
      executable: process.execPath,
      args: [
        "-e",
        `const describe = process.argv[1] === "omitted" ? {} : {dataInvariants:[{name:"unique"}]};
        require("node:readline").createInterface({input:process.stdin}).on("line", line =>
          console.log(JSON.stringify({id:JSON.parse(line).id,ok:true,accepted:true,describe})))`,
        name,
      ],
    })),
  });
  expect(result.issues.filter((issue) => issue.startsWith("omitted "))).toHaveLength(
    result.completed,
  );
  expect(result.issues.filter((issue) => issue.startsWith("populated "))).toHaveLength(
    result.completed,
  );
});

test("managed mappings opt in with ignoreDatabaseDirectives on the wire", async () => {
  const result = await runFrontend({
    seeds: 0,
    oracle: {
      checkFrontend: () => ({ accepted: true, describe: {} }),
      close() {},
    },
    workers: [
      {
        name: "managed",
        executable: process.execPath,
        args: [
          "-e",
          `require("node:readline").createInterface({input:process.stdin}).on("line", line => {
        const request = JSON.parse(line);
        const mapped = request.hostMode === "managed" && request.policyVd.includes("@table");
        const accepted = !mapped || request.ignoreDatabaseDirectives === true;
        console.log(JSON.stringify({id:request.id,ok:true,accepted,describe:{}}));
      })`,
        ],
      },
    ],
  });
  const failures = result.issues.filter((issue) => issue.startsWith("managed "));
  expect(failures).toHaveLength(1);
  expect(failures[0]).toContain("mapping-managed");
});

import { expect, test } from "vitest";
import { diffRequestResults, scenarios } from "@useverdict/conformance";
import { evaluateBundle } from "@useverdict/oracle";
import { evaluateWithSouffle } from "verdict-conformance-souffle";
import { LeanSpecWorker, resolveLeanSpecBinary } from "../src/coordinator.js";

test.each(["pg", "sqlite"] as const)(
  "committed %s policies agree across the Oracle Triad",
  async (dialect) => {
    const lean = new LeanSpecWorker(resolveLeanSpecBinary());
    try {
      for (const bundle of scenarios(dialect)) {
        const expected = evaluateBundle(bundle);
        const actual = await lean.evaluate(bundle);
        expect(diffRequestResults("oracle", expected, "lean", actual), bundle.seed).toBeNull();
        expect(
          diffRequestResults("oracle", expected, "souffle", evaluateWithSouffle(bundle)),
          bundle.seed,
        ).toBeNull();
      }
    } finally {
      await lean.close();
    }
  },
  60000,
);

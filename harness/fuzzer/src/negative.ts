import {
  createNegativeWorker as createWorker,
  runNegativeCampaign as runCampaign,
} from "@useverdict/conformance";
import type { NegativeOptions } from "@useverdict/conformance";
import { goBinary, tsCli, workspaceRoot } from "./targets.js";
import type { SdkFilter } from "./targets.js";
import { resolve } from "node:path";
export {
  generateNegativeCase,
  mutatePolicyVd,
  declaresUntypedTableArg,
  NegativeWorker,
  NegativeWatchdogError,
} from "@useverdict/conformance";
export type {
  NegativeCampaignSummary,
  NegativeCase,
  NegativeWorkerResponse,
} from "@useverdict/conformance";
const commands = {
  go: { name: "go-negative", executable: goBinary, args: ["--negative-stdio"] },
  ts: { name: "ts-negative", executable: process.execPath, args: [tsCli, "--negative-stdio"] },
};
export function createNegativeWorker(kind: "go" | "ts") {
  return createWorker(commands[kind]);
}
export type HarnessNegativeOptions = Omit<NegativeOptions, "workers"> & { sdk?: SdkFilter };
export async function runNegativeCampaign(options: HarnessNegativeOptions) {
  const summary = await runCampaign({
    ...options,
    workers:
      options.sdk === "go"
        ? [commands.go]
        : options.sdk === "ts"
          ? [commands.ts]
          : [commands.go, commands.ts],
    outDir: resolve(workspaceRoot, "reproducers"),
  });
  for (const name of ["go-negative", "ts-negative"])
    summary.scores[name] ??= { passed: 0, failed: 0, signatures: {} };
  return summary;
}

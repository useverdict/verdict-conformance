import { expect, test, vi } from "vitest";
vi.mock("@useverdict/conformance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@useverdict/conformance")>();
  return { ...actual, campaignLevel2Bundle: vi.fn(actual.campaignLevel2Bundle) };
});
import { campaignLevel2Bundle } from "@useverdict/conformance";
import { runTriadCampaign } from "../src/coordinator.js";
test("Oracle Triad 200-seed smoke campaign (100 Level 1 + 100 Level 2) passes with zero discrepancies", async () => {
  const summary = await runTriadCampaign({
    level1Count: 100,
    level2Count: 100,
    seedPrefix: "ci-smoke",
  });

  expect(summary.totalSeeds).toBe(200);
  expect(summary.discrepancies).toEqual([]);
}, 60_000);

test("Triad exercises both mapped Level 2 profiles", async () => {
  vi.mocked(campaignLevel2Bundle).mockClear();
  await runTriadCampaign({ level1Count: 0, level2Count: 3, seedPrefix: "profiles" });
  expect(vi.mocked(campaignLevel2Bundle).mock.calls).toEqual([
    ["profiles-l2-1", "pg", true],
    ["profiles-l2-2", "sqlite", true],
  ]);
}, 60000);

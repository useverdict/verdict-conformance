#!/usr/bin/env node
import { createInterface } from "node:readline";
import { evaluateBundle } from "./evaluator.js";
import type { WorkerRequest, WorkerResponse } from "./types.js";

if (process.argv[2] !== "--stdio") {
  process.stderr.write("Usage: verdict-oracle --stdio\n");
  process.exitCode = 1;
} else {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let id = "";
    let response: WorkerResponse;
    try {
      const request = JSON.parse(line) as WorkerRequest;
      if (typeof request?.id !== "string") throw new Error("Invalid worker request ID");
      id = request.id;
      response = { id, ok: true, requests: evaluateBundle(request.bundle) };
    } catch (error) {
      response = {
        id,
        ok: false,
        error: {
          code: "INVALID_BUNDLE",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    process.stdout.write(JSON.stringify(response) + "\n");
  }
}

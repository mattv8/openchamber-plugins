import { expect, test } from "bun:test";
import { parsePlan } from "../../src/plugin/acp/plan.js";

test("accepts bounded plan snapshots and rejects malformed entries", () => {
  const entry = { content: "Inspect", status: "in_progress", priority: "high" } as const;
  expect(parsePlan({ entries: [entry] })).toEqual([{ content: "Inspect", status: "in_progress", priority: "high" }]);
  expect(parsePlan({ entries: [{ ...entry, status: "unknown" }] })).toBeUndefined();
  expect(parsePlan({ entries: Array.from({ length: 201 }, () => entry) })).toBeUndefined();
  expect(parsePlan({ entries: [{ ...entry, content: "x".repeat(2001) }] })).toBeUndefined();
});

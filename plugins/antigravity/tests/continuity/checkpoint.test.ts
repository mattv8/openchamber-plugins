import { expect, test } from "bun:test";
import { checkpoint, digest, selectGap } from "../../src/plugin/continuity/checkpoint.js";

const prefix = [{ id: "one", type: "user", text: "first" }];
const binding = { directory: "/project", sessionID: "s", sessionId: "peer", generation: "active" };
const pending = checkpoint(binding, prefix);
const reply = {
  id: "two", type: "assistant", model: { providerID: "antigravity" }, finish: "stop",
  native: { turnMarker: pending.marker, replyDigest: digest("reply") }, content: [{ type: "text", text: "reply" }],
};
const foreign = { id: "three", type: "assistant", model: { providerID: "anthropic" }, finish: "stop" };
const records = [...prefix, reply, foreign];

test("only a completed reply for the pending dispatch confirms the boundary", () => {
  expect(selectGap(binding, pending, records)).toEqual([foreign]);
  expect(JSON.stringify(pending)).not.toContain("first");
  expect(() => selectGap(binding, pending, prefix)).toThrow();
  expect(() => selectGap(binding, pending, [...prefix, reply, reply])).toThrow();
  expect(() => selectGap(binding, pending, [...prefix, { ...reply, error: {} }])).toThrow();
  expect(() => selectGap(binding, pending, [...prefix, { ...reply, content: [] }])).toThrow();
  expect(() => selectGap(binding, pending, [...prefix, { ...reply, native: {} }, foreign])).toThrow();
  expect(() => selectGap(binding, pending, [...records, { ...reply, native: {} }])).toThrow();
});

test("reverted, edited, moved and invalidated conversations cannot reuse the cursor", () => {
  expect(() => selectGap(binding, pending, records.slice(1))).toThrow();
  expect(() => selectGap(binding, pending, [{ ...prefix[0], text: "edited" }, reply])).toThrow();
  for (const key of Object.keys(binding)) {
    expect(() => selectGap({ ...binding, [key]: "other" }, pending, records)).toThrow();
  }
});

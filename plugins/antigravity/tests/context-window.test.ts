import { expect, test } from "bun:test";
import { capWindow, createContextTracker, fillLimit, isUsableWindow, parseStoredWindows, reportedContextTokens } from "../src/plugin/context-window.js";

test("validates and parses stored windows defensively", () => {
  for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(isUsableWindow(value)).toBe(false);
  expect(isUsableWindow(1)).toBe(true);
  expect(parseStoredWindows(null).size).toBe(0);
  expect(parseStoredWindows(["bad"]).size).toBe(0);
  expect([...parseStoredWindows({ good: 100, bad: -1, text: "100" })]).toEqual([["good", 100]]);
  expect(parseStoredWindows(new Proxy({}, { ownKeys() { throw new Error(); } })).size).toBe(0);
});

test("caps reported usage across windows", () => {
  expect([1_000_000, 1_048_576, 100_000, 80_000, 20_000, 0].map(fillLimit)).toEqual([740_000, 778_860, 20_000, 4_000, 0, 0]);
  expect(capWindow([], undefined)).toBe(1_000_000);
  expect(capWindow([1_000_000, 100_000], 200_000)).toBe(100_000);
  expect(capWindow([], 200_000)).toBe(200_000);
  expect(reportedContextTokens({ used: 900_000, output: 5, thought: 10, window: 1_000_000 })).toBe(739_985);
  expect(reportedContextTokens({ used: 10, output: 0, thought: 0, window: 1_000_000 })).toBe(10);
  expect(reportedContextTokens({ used: undefined, output: 0, thought: 0, window: 1_000_000 })).toBe(1);
  expect(reportedContextTokens({ used: 100, output: 100, thought: 0, window: 20_000 })).toBe(1);
});

test("tracks the last reading per session", () => {
  const tracker = createContextTracker();
  tracker.note("a", 10);
  tracker.note("a", 20);
  expect(tracker.last("a")).toBe(20);
  expect(tracker.last("b")).toBeUndefined();
  tracker.forget("a");
  expect(tracker.last("a")).toBeUndefined();
});

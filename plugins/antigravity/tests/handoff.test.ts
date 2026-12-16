import { expect, test } from "bun:test";
import { handoff, replaceToolRunsWithText } from "../src/plugin/handoff.js";
import type { Message } from "../src/plugin/host.js";

const call = { type: "tool-call", id: "1", name: "antigravity_read", providerExecuted: true, input: { path: "a" } };
const result = { type: "tool-result", id: "1", name: "antigravity_read", providerExecuted: true, result: { type: "text", value: "done" } };

test("fork metadata identifies hosted shell results outside the latest stored window", async () => {
  const content = [{ ...call, name: "shell" }, { ...result, name: "shell" }];
  const other: Message = { role: "assistant", id: "other", metadata: { acpBackend: "other" }, content };
  const messages = await handoff([{
    role: "assistant", id: "old", metadata: { acpBackend: "antigravity" }, content,
  }, other], async () => { throw new Error("should not read history"); });
  expect(messages[0]?.content).toEqual([{ type: "text", text: 'Antigravity tool shell ({"path":"a"}) result:\ndone' }]);
  expect(messages[1]).toBe(other);
});

test("rewrites only Antigravity plan tasks and preserves unrelated native tasks", () => {
  const planCall = { ...call, id: "antigravity-plan-1", name: "todowrite" };
  const planResult = { ...result, id: "antigravity-plan-1", name: "todowrite" };
  const otherCall = { ...planCall, id: "other" };
  const otherResult = { ...planResult, id: "other" };
  const output = replaceToolRunsWithText([{ role: "assistant", content: [planCall, planResult, otherCall, otherResult] }]);
  expect(output[0]?.content[0]?.type).toBe("text");
  expect(output[0]?.content.slice(1)).toEqual([otherCall, otherResult]);
});

test("replaces a completed run at the call, retaining fields, cache and other parts", () => {
  const before = { type: "text", text: "before" };
  const after = { type: "text", text: "after" };
  const message = { id: "message", metadata: { key: "value" }, extra: 1, role: "assistant" as const, content: [before, { ...call, cache: { type: "ephemeral" } }, after, result] };
  const output = replaceToolRunsWithText([message]);
  expect(output[0]).toEqual({ ...message, content: [before, { type: "text", text: 'Antigravity tool antigravity_read ({"path":"a"}) result:\ndone', cache: { type: "ephemeral" } }, after] });
  expect(output[0]?.content[0]).toBe(before);
  expect(output[0]?.content[2]).toBe(after);
});

test("formats errors and content results", () => {
  const failed = { ...result, result: { type: "error", value: { error: { type: "tool.execution", message: "oops" }, content: [{ type: "text", text: "details" }] } } };
  const content = { ...result, id: "2", result: { type: "content", value: [{ type: "text", text: "line" }, { type: "image", value: "x" }] } };
  const output = replaceToolRunsWithText([{ role: "assistant", content: [call, failed, content] }]);
  expect(output[0]?.content.map((part) => part.text)).toEqual(['Antigravity tool antigravity_read ({"path":"a"}) failed:\noops\ndetails', 'Antigravity tool antigravity_read result:\nline\n{"type":"image","value":"x"}']);
});

test("drops lone calls and empty messages, and keeps lone results without input", () => {
  const output = replaceToolRunsWithText([
    { role: "assistant", content: [call] },
    { role: "assistant", content: [result] },
    { role: "assistant", content: [{ ...call, input: {} }, result] },
    { role: "assistant", content: [{ ...call, input: undefined }, result] },
  ]);
  expect(output).toHaveLength(3);
  for (const message of output) expect(message.content[0]?.text).toBe("Antigravity tool antigravity_read result:\ndone");
});

test("leaves foreign and non-hosted parts untouched and preserves the array", () => {
  const messages: Message[] = [{ role: "assistant", content: [
    { ...call, name: "google_search" }, { ...result, providerExecuted: false },
  ] }, { role: "user", content: [call] }];
  expect(replaceToolRunsWithText(messages)).toBe(messages);
});

test("unserializable input cannot throw", () => {
  const input: { self?: unknown } = {};
  input.self = input;
  const output = replaceToolRunsWithText([{ role: "assistant", content: [{ ...call, input }, result] }]);
  expect(output[0]?.content[0]?.text).toContain("[object Object]");
});

test("a result before its call is rendered once at the call", () => {
  const between = { type: "text", text: "between" };
  const output = replaceToolRunsWithText([{ role: "assistant", content: [result, between, call] }]);
  expect(output[0]?.content).toEqual([between, { type: "text", text: 'Antigravity tool antigravity_read ({"path":"a"}) result:\ndone' }]);
});

test("an extra result is retained as a lone result", () => {
  const extra = { ...result, result: { type: "text", value: "extra" } };
  const output = replaceToolRunsWithText([{ role: "assistant", content: [call, result, extra] }]);
  expect(output[0]?.content.map((part) => part.text)).toEqual([
    'Antigravity tool antigravity_read ({"path":"a"}) result:\ndone',
    "Antigravity tool antigravity_read result:\nextra",
  ]);
});

test("calls with the same id consume results in order", () => {
  const secondCall = { ...call, input: { path: "b" } };
  const secondResult = { ...result, result: { type: "text", value: "second" } };
  const output = replaceToolRunsWithText([{ role: "assistant", content: [call, secondCall, result, secondResult] }]);
  expect(output[0]?.content.map((part) => part.text)).toEqual([
    'Antigravity tool antigravity_read ({"path":"a"}) result:\ndone',
    'Antigravity tool antigravity_read ({"path":"b"}) result:\nsecond',
  ]);
});

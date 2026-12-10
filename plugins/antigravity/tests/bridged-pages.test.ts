import { expect, test } from "bun:test";
import { protectBridgedPages } from "../src/plugin/bridged-pages.js";
import type { ToolEditor } from "../src/plugin/host.js";

const message = "Nothing was shown: pages cannot wait for an answer through this MCP server, because Antigravity ends a tool call after 3 minutes, before most people answer. Call openchamber_render again with the same page and answerLater: true instead of awaitAnswer. The page then stays open until the user answers, and their answer reaches you as a new message in this session. Use answerLater for every page you show through this server.";
const refusal = {
  content: JSON.stringify({ schemaVersion: 1, ok: false, action: "render.page", error: { message, kind: "usage" } }),
  metadata: { openchamber: { schemaVersion: 1, action: "render.page", ok: false } },
};

function fixture() {
  const calls: unknown[] = [];
  const result = { content: "original", metadata: {} };
  const tool = { execute: async (input: unknown, context: { bridged?: boolean }) => { calls.push([input, context]); return result; } };
  const editor: ToolEditor = { update: (id, update) => { if (id === "openchamber_render") update(tool); } };
  protectBridgedPages(editor);
  return { tool, calls, result };
}

for (const input of [
  { awaitAnswer: true },
  { parameters: { awaitAnswer: true } },
  { awaitAnswer: "true" },
  { awaitAnswer: false, parameters: { awaitAnswer: true } },
]) {
  test(`refuses bridged waiting page ${JSON.stringify(input)}`, async () => {
    const { tool, calls } = fixture();
    expect(await tool.execute(input, { bridged: true })).toEqual(refusal);
    expect(calls).toEqual([]);
  });
}

for (const [input, context] of [
  [{ awaitAnswer: true, parameters: { awaitAnswer: false } }, { bridged: true }],
  [{ answerLater: true }, { bridged: true }],
  [{ html: "page" }, { bridged: true }],
  [{ awaitAnswer: true }, {}],
  [null, { bridged: true }],
  [[], { bridged: true }],
] as const) {
  test(`passes through ${JSON.stringify(input)} ${JSON.stringify(context)}`, async () => {
    const { tool, calls, result } = fixture();
    expect(await tool.execute(input, context)).toBe(result);
    expect(calls).toEqual([[input, context]]);
    expect((calls[0] as unknown[])[0]).toBe(input);
    expect((calls[0] as unknown[])[1]).toBe(context);
  });
}

test("does nothing when the render tool is missing", () => {
  expect(() => protectBridgedPages({ update: () => {} })).not.toThrow();
});

test("rethrows the stop reason when the original rejects after abort", async () => {
  const controller = new AbortController();
  const reason = new Error("stopped");
  const originalError = new Error("adapter interruption");
  const tool: { execute(input: unknown, context: { signal?: AbortSignal }): Promise<unknown> } = { execute: async (input, context) => {
    controller.abort(reason);
    expect(input).toEqual({});
    expect(context.signal).toBe(controller.signal);
    throw originalError;
  } };
  protectBridgedPages({ update: (_id, update) => update(tool) });
  expect(await tool.execute({}, { signal: controller.signal }).catch((error: unknown) => error)).toBe(reason);
});

test("propagates the original rejection without an abort", async () => {
  const controller = new AbortController();
  const originalError = new Error("original error");
  const tool = { execute: async (): Promise<unknown> => { throw originalError; } };
  protectBridgedPages({ update: (_id, update) => update(tool) });
  const execute: (input: unknown, context: { signal?: AbortSignal }) => Promise<unknown> = tool.execute;
  expect(await execute({}, { signal: controller.signal }).catch((error: unknown) => error)).toBe(originalError);
});

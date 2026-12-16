import { expect, test } from "bun:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createBridge } from "../../src/plugin/bridge/index.js";

test("lists tools before activation and settles a native call once", async () => {
  const bridge = await createBridge();
  const parts: LanguageModelV3StreamPart[] = [];
  let ready = false;
  const dispose = bridge.begin({
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    emit: (part) => parts.push(part),
    signal: new AbortController().signal,
    ready: () => ready,
  });
  const request = async (method: string, params: object = {}) => {
    const response = await fetch(bridge.server.url, {
      method: "POST",
      headers: { "content-type": "application/json", [bridge.server.headers[0]!.name]: bridge.server.headers[0]!.value },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return response.json() as Promise<{ result?: { tools?: { name: string }[]; content?: unknown[] }; error?: unknown }>;
  };
  try {
    expect((await request("tools/list")).result?.tools?.[0]?.name).toBe("example");
    expect((await request("tools/call", { name: "example", arguments: {} })).error).toBeDefined();
    expect(parts).toHaveLength(0);
    ready = true;
    const pending = request("tools/call", { name: "example", arguments: { a: 1 } });
    while (!parts.length) await Bun.sleep(1);
    const part = parts[0]!;
    expect(part.type).toBe("tool-call");
    const settle = Object.getOwnPropertyDescriptor(part, Symbol.for("@opencode/plugin/tool-settlement"))!.value;
    settle({ status: "completed", content: [{ type: "text", text: "done" }] });
    expect((await pending).result?.content).toEqual([{ type: "text", text: "done" }]);
  } finally {
    dispose();
    await bridge.close();
  }
});

test("rejects unauthorized calls and withdraws pending calls on disposal", async () => {
  const bridge = await createBridge();
  const parts: LanguageModelV3StreamPart[] = [];
  const dispose = bridge.begin({
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    emit: (part) => parts.push(part),
    signal: new AbortController().signal,
    ready: () => true,
  });
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "example", arguments: {} } });
  try {
    const unauthorized = await fetch(bridge.server.url, { method: "POST", body: payload });
    expect(unauthorized.status).toBe(401);
    expect(parts).toHaveLength(0);
    const header = bridge.server.headers[0]!;
    const call = () => fetch(bridge.server.url, { method: "POST", headers: { [header.name]: header.value }, body: payload });
    const first = call();
    const second = call();
    while (parts.length < 2) await Bun.sleep(1);
    const [one, two] = parts;
    if (one?.type !== "tool-call" || two?.type !== "tool-call") throw new Error("Expected tool calls");
    expect(one.toolCallId).not.toBe(two.toolCallId);
    const withdrawal = Object.getOwnPropertyDescriptor(one, Symbol.for("@opencode/plugin/tool-withdrawal"))!.value as AbortSignal;
    const settle = Object.getOwnPropertyDescriptor(one, Symbol.for("@opencode/plugin/tool-settlement"))!.value;
    dispose();
    expect(withdrawal.aborted).toBe(true);
    settle({ status: "completed", content: [{ type: "text", text: "late" }] });
    expect((await (await first).json() as { error?: unknown }).error).toBeDefined();
    expect((await (await second).json() as { error?: unknown }).error).toBeDefined();
  } finally {
    dispose();
    await bridge.close();
  }
});

test("refuses waiting pages and unadvertised tools before dispatch", async () => {
  const bridge = await createBridge();
  const parts: LanguageModelV3StreamPart[] = [];
  const dispose = bridge.begin({
    tools: [{ type: "function", name: "openchamber_render", inputSchema: { type: "object" } }],
    emit: (part) => parts.push(part),
    signal: new AbortController().signal,
    ready: () => true,
  });
  const header = bridge.server.headers[0]!;
  const call = async (params: object) => {
    const response = await fetch(bridge.server.url, {
      method: "POST",
      headers: { [header.name]: header.value },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    });
    return response.json() as Promise<{ error?: unknown; result?: { isError?: boolean } }>;
  };
  try {
    expect((await call({ name: "unknown" })).error).toBeDefined();
    expect((await call({ name: "openchamber_render", arguments: { parameters: { awaitAnswer: true } } })).result?.isError).toBe(true);
    expect(parts).toHaveLength(0);
  } finally {
    dispose();
    await bridge.close();
  }
});

test("withdraws a native call when the HTTP client disconnects", async () => {
  const bridge = await createBridge();
  const parts: LanguageModelV3StreamPart[] = [];
  const dispose = bridge.begin({
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    emit: (part) => parts.push(part),
    signal: new AbortController().signal,
    ready: () => true,
  });
  const client = new AbortController();
  const header = bridge.server.headers[0]!;
  try {
    const result = fetch(bridge.server.url, {
      method: "POST",
      headers: { [header.name]: header.value },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "example" } }),
      signal: client.signal,
    }).catch(() => undefined);
    while (!parts.length) await Bun.sleep(1);
    const withdrawal = Object.getOwnPropertyDescriptor(parts[0]!, Symbol.for("@opencode/plugin/tool-withdrawal"))!.value as AbortSignal;
    client.abort();
    await result;
    const deadline = Date.now() + 2000;
    while (!withdrawal.aborted && Date.now() < deadline) await Bun.sleep(1);
    expect(withdrawal.aborted).toBe(true);
  } finally {
    dispose();
    await bridge.close();
  }
});

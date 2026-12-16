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

test("cancellation withdraws only a uniquely identified call in the current turn", async () => {
  const bridge = await createBridge();
  const parts: LanguageModelV3StreamPart[] = [];
  const dispose = bridge.begin({
    tools: [{ type: "function", name: "example", inputSchema: { type: "object" } }],
    emit: (part) => parts.push(part),
    signal: new AbortController().signal,
    ready: () => true,
  });
  const header = bridge.server.headers[0]!;
  const post = (message: object, authenticated = true) => fetch(bridge.server.url, {
    method: "POST",
    headers: authenticated ? { [header.name]: header.value } : {},
    body: JSON.stringify(message),
  });
  const call = (id: number) => post({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "example" } });
  const cancel = (requestId: unknown, authenticated = true) => post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }, authenticated);
  const signal = (index: number) => Object.getOwnPropertyDescriptor(parts[index]!, Symbol.for("@opencode/plugin/tool-withdrawal"))!.value as AbortSignal;
  try {
    const first = call(1);
    while (parts.length < 1) await Bun.sleep(1);
    const other = call(2);
    while (parts.length < 2) await Bun.sleep(1);
    expect((await cancel(1, false)).status).toBe(401);
    expect(signal(0).aborted).toBe(false);
    expect((await cancel(1)).status).toBe(202);
    expect(signal(0).aborted).toBe(true);
    expect(signal(1).aborted).toBe(false);
    expect((await (await first).json() as { error?: unknown }).error).toBeDefined();
    const reused = call(1);
    while (parts.length < 3) await Bun.sleep(1);
    expect((await cancel(1)).status).toBe(202);
    expect(signal(2).aborted).toBe(false);
    expect((await cancel(null)).status).toBe(202);
    expect(signal(1).aborted).toBe(false);
    const duplicate = call(2);
    while (parts.length < 4) await Bun.sleep(1);
    expect((await cancel(2)).status).toBe(202);
    expect(signal(1).aborted).toBe(false);
    expect(signal(3).aborted).toBe(false);
    await post({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const afterList = call(3);
    while (parts.length < 5) await Bun.sleep(1);
    expect((await cancel(3)).status).toBe(202);
    expect(signal(4).aborted).toBe(false);
    dispose();
    await Promise.all([other, reused, duplicate, afterList]);
  } finally {
    dispose();
    await bridge.close();
  }
});

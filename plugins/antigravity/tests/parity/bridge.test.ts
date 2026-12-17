import { expect, test } from "bun:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { createBridge } from "../../src/plugin/bridge/index.js";
import { captureToolGuidance } from "../../src/plugin/bridge/guidance.js";

test("directory contains only current unambiguous visible MCP identifiers", async () => {
  const bridge = await createBridge();
  const controller = new AbortController();
  const dispose = bridge.begin({
    tools: [
      { type: "function", name: "docs_search", description: "private prose", inputSchema: { type: "object", description: "private schema" } },
      { type: "function", name: "run_code", inputSchema: { type: "object" } },
      { type: "function", name: "shared", inputSchema: { type: "object" } },
      { type: "function", name: "bad/name", inputSchema: { type: "object" } },
    ],
    guidance: { execute: "run_code", catalog: "private catalog", servers: [
      { name: "private server", instructions: "private instructions", tools: ["docs_search", "missing", "bad/name", "shared"], namespace: "docs" },
      { name: "other", instructions: "private text", tools: ["shared"], namespace: "duplicate" },
      { name: "third", instructions: "", tools: [], namespace: "duplicate" },
      { name: "invalid", instructions: "", tools: [], namespace: "https://example.com" },
    ] },
    emit: () => {}, signal: controller.signal, ready: () => false,
  });
  try {
    expect(JSON.parse(bridge.directory()!)).toEqual({ directTools: ["docs_search"], codeMode: { execute: "run_code", namespaces: ["docs"] } });
    controller.abort();
    expect(bridge.directory()).toBeUndefined();
    dispose();
    expect(bridge.directory()).toBeUndefined();
  } finally {
    dispose();
    await bridge.close();
  }
});

test("directory skips unsupported, ambiguous, empty and oversized snapshots", async () => {
  const bridge = await createBridge();
  const base: Parameters<typeof bridge.begin>[0] = {
    tools: [{ type: "function", name: "a", inputSchema: { type: "object" } }],
    emit: () => {}, signal: new AbortController().signal, ready: () => true,
  };
  const check = (turn: Parameters<typeof bridge.begin>[0]) => {
    const dispose = bridge.begin(turn);
    try { expect(bridge.directory()).toBeUndefined(); } finally { dispose(); }
  };
  try {
    check(base);
    check({ ...base, guidance: { servers: [] } });
    check({ ...base, tools: [...base.tools, ...base.tools], guidance: { servers: [{ name: "s", instructions: "", tools: ["a"] }] } });
    check({ ...base, tools: [{ type: "function", name: "bad/execute", inputSchema: { type: "object" } }], guidance: { execute: "bad/execute", servers: [{ name: "s", instructions: "", tools: [], namespace: "s" }] } });
    const names = Array.from({ length: 100 }, (_, i) => `tool${i}_${"x".repeat(80)}`);
    check({ ...base, tools: names.map((name) => ({ type: "function", name, inputSchema: { type: "object" } })), guidance: { servers: [{ name: "s", instructions: "", tools: names }] } });
  } finally { await bridge.close(); }
});

test("reads only valid symbol-bound host guidance", () => {
  const guidance = { servers: [{ name: "docs", instructions: "Use the index", tools: ["docs_search"] }] };
  const event = Object.defineProperty({}, Symbol.for("@opencode/plugin/tool-guidance"), { value: guidance });
  const read = captureToolGuidance(event);
  guidance.servers[0]!.tools = ["renamed"];
  expect(read?.()).toEqual(guidance);
  expect(captureToolGuidance({ guidance })).toBeUndefined();
  expect(captureToolGuidance(Object.create(event))).toBeUndefined();
  expect(captureToolGuidance(null)).toBeUndefined();
  const invalid = Object.defineProperty({}, Symbol.for("@opencode/plugin/tool-guidance"), { value: { servers: [{ name: "docs", instructions: "", tools: [1] }] } });
  expect(captureToolGuidance(invalid)?.()).toBeUndefined();
});
test("advertises current server guidance and catalog only for visible tools", async () => {
  const bridge = await createBridge();
  const abort = new AbortController();
  const dispose = bridge.begin({
    tools: [
      { type: "function", name: "docs_search", description: "Search docs", inputSchema: { type: "object" } },
      { type: "function", name: "execute", description: "Run code", inputSchema: { type: "object" } },
    ],
    guidance: { execute: "execute", catalog: "CATALOG", servers: [
      { name: "docs", instructions: "Use the index", tools: ["docs_search", "docs_hidden"] },
      { name: "hidden", instructions: "SECRET STALE", tools: ["old_name"] },
    ] },
    emit: () => {}, signal: abort.signal, ready: () => true,
  });
  const header = bridge.server.headers[0]!;
  const request = async (method: string) => (await (await fetch(bridge.server.url, {
    method: "POST", headers: { [header.name]: header.value },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  })).json()) as { result: { instructions?: string; tools?: { name: string; description?: string }[] } };
  try {
    const init = (await request("initialize")).result.instructions!;
    expect(init).toContain("docs_search");
    expect(init).toContain("Use the index");
    expect(init).not.toContain("docs_hidden");
    expect(init).not.toContain("SECRET STALE");
    const tools = (await request("tools/list")).result.tools!;
    expect(tools.find((tool) => tool.name === "docs_search")?.description).toContain("Use the index");
    expect(tools.find((tool) => tool.name === "execute")?.description).toContain("CATALOG");
    expect(tools.find((tool) => tool.name === "docs_search")?.description).not.toContain("CATALOG");
    abort.abort();
    expect((await request("initialize")).result.instructions).toBeUndefined();
    expect((await request("tools/list")).result.tools).toEqual([]);
  } finally {
    dispose();
    await bridge.close();
  }
});

test("does not attach ambiguous server claims or stale guidance to another turn", async () => {
  const bridge = await createBridge();
  const header = bridge.server.headers[0]!;
  const request = async (method: string) => (await (await fetch(bridge.server.url, {
    method: "POST", headers: { [header.name]: header.value },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  })).json()) as { result: { instructions?: string; tools?: { name: string; description?: string }[] } };
  const base: Parameters<typeof bridge.begin>[0] = { tools: [
    { type: "function", name: "shared", inputSchema: { type: "object" } },
    { type: "function", name: "execute", inputSchema: { type: "object" } },
  ], emit: () => {}, signal: new AbortController().signal, ready: () => true };
  const dispose = bridge.begin({ ...base, guidance: { execute: "execute", servers: [
    { name: "one", instructions: "ONE", tools: ["shared"] },
    { name: "two", instructions: "TWO", tools: ["shared"] },
    { name: "mode", instructions: "MODE", tools: [], namespace: "mode" },
  ] } });
  try {
    const instructions = (await request("initialize")).result.instructions!;
    expect(instructions).toContain("mode");
    expect(instructions).not.toContain("ONE");
    expect(instructions).not.toContain("TWO");
    const listed = (await request("tools/list")).result.tools!;
    expect(listed.find(tool => tool.name === "execute")?.description).toContain("MODE");
    dispose();
    const end = bridge.begin(base);
    try {
      expect((await request("initialize")).result.instructions).toBeUndefined();
      const tools = (await request("tools/list")).result.tools!;
      expect(tools.find((tool) => tool.name === "execute")?.description).toContain("return search(");
      expect(tools.find((tool) => tool.name === "shared")?.description).toBeUndefined();
    } finally { end(); }
  } finally {
    dispose();
    await bridge.close();
  }
});

test("bounds aggregate UTF-8 guidance and prioritizes discovery and catalog on the execute alias", async () => {
  const bridge = await createBridge();
  const servers = Array.from({ length: 30 }, (_, i) => ({
    name: `server${i}`, instructions: `BEGIN${i}:${"界".repeat(1000)}:END${i}`,
    tools: [`tool${i}`], namespace: `namespace${i}`,
  }));
  const catalog = `CATALOG:${"x".repeat(48_000)}:ENDCATALOG`;
  const dispose = bridge.begin({
    tools: [
      ...servers.map((server) => ({ type: "function" as const, name: server.tools[0]!, inputSchema: { type: "object" as const } })),
      { type: "function", name: "run_code", inputSchema: { type: "object" } },
      { type: "function", name: "execute", inputSchema: { type: "object" } },
    ],
    guidance: { execute: "run_code", catalog, servers },
    emit: () => {}, signal: new AbortController().signal, ready: () => true,
  });
  const header = bridge.server.headers[0]!;
  const request = async (method: string) => (await (await fetch(bridge.server.url, {
    method: "POST", headers: { [header.name]: header.value },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  })).json()) as { result: { instructions?: string; tools?: { name: string; description?: string }[] } };
  try {
    const instructions = (await request("initialize")).result.instructions!;
    expect(Buffer.byteLength(instructions)).toBeLessThanOrEqual(65_536);
    for (let i = 0; i < servers.length; i++) {
      expect(instructions.includes(`BEGIN${i}:`)).toBe(instructions.includes(`:END${i}`));
    }
    const tools = (await request("tools/list")).result.tools!;
    const added = tools.map((tool) => tool.description ?? "").join("");
    expect(Buffer.byteLength(added)).toBeLessThanOrEqual(65_536);
    const alias = tools.find((tool) => tool.name === "run_code")?.description;
    expect(alias).toContain("return search(");
    expect(alias).toContain(catalog);
    expect(tools.find((tool) => tool.name === "execute")?.description).toBeUndefined();
    for (let i = 0; i < servers.length; i++) {
      expect(added.includes(`BEGIN${i}:`)).toBe(added.includes(`:END${i}`));
    }
  } finally {
    dispose();
    await bridge.close();
  }
});

test("does not infer an execute tool when host guidance omits its name", async () => {
  const bridge = await createBridge();
  const dispose = bridge.begin({
    tools: [{ type: "function", name: "execute", inputSchema: { type: "object" } }],
    guidance: { catalog: "CATALOG", servers: [{ name: "hidden", instructions: "SECRET", tools: [], namespace: "hidden" }] },
    emit: () => {}, signal: new AbortController().signal, ready: () => true,
  });
  const header = bridge.server.headers[0]!;
  const request = async (method: string) => (await (await fetch(bridge.server.url, {
    method: "POST", headers: { [header.name]: header.value },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  })).json()) as { result: { instructions?: string; tools?: { description?: string }[] } };
  try {
    expect((await request("initialize")).result.instructions).toBeUndefined();
    expect((await request("tools/list")).result.tools?.[0]?.description).toBeUndefined();
  } finally {
    dispose();
    await bridge.close();
  }
});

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

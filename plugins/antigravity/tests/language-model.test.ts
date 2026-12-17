import { expect, test } from "bun:test";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { join } from "node:path";
import { AGENT_HEADER, createLanguageModel as createModel, createRenderer, formatToolResult, FRESH_NOTICE, INPUT_OPTION, KIND_HEADER, MISSING_AGENT_MESSAGE, NO_INPUT_NOTICE, PARTIAL_NOTICE, REFUSAL_MESSAGE, SESSION_HEADER, toFinishReason, toUsage } from "../src/plugin/language-model.js";
import type { Dependencies } from "../src/plugin/language-model.js";
import { DeliveryNotRecorded, TurnDeclined } from "../src/plugin/types.js";
import type { PromptPart, SessionLayer, SubmittedInput, TurnObserver, TurnResult } from "../src/plugin/types.js";
import { groupModels } from "../src/plugin/catalog.js";

const options = (headers: Record<string, string>): LanguageModelV3CallOptions => ({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }], headers: { [AGENT_HEADER]: "build", ...headers } });
const turn = { stopReason: "end_turn", usage: { output: 2, thought: 3 }, contextTokens: 7 };
const createLanguageModel = (id: string, dependencies: Omit<Dependencies, "takeInput" | "beforeSend"> & Partial<Pick<Dependencies, "takeInput" | "beforeSend">>) =>
  createModel(id, { takeInput: () => ({ parts: [{ kind: "text", text: "hello" }], messageIDs: ["id"] }), beforeSend: async () => {}, ...dependencies });

test("a consumed page is dropped while ordinary user input remains", async () => {
  const answer = { messageID: "page", callID: "call", sha256: "a".repeat(64) };
  const calls: string[] = [];
  let prompt: readonly PromptPart[] = [];
  const model = createLanguageModel("model", {
    groups: () => [],
    takeInput: () => ({ parts: [{ kind: "text", text: "before" }, { kind: "text", text: "page text" }, { kind: "text", text: "after" }], messageIDs: ["user"], pages: [{ answer, partIndex: 1 }] }),
    pageAnswers: async (mode) => { calls.push(mode); return [{ messageID: "page", status: mode === "verify" ? "verified" : "consumed" }]; },
    run: async (_request, observer, signal) => { await observer.beforePrompt(); prompt = await observer.claimPages!(signal); return turn; },
  });
  const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  const reader = stream.getReader();
  while (!(await reader.read()).done) { /* Drain the stream. */ }
  expect(calls).toEqual(["verify", "claim"]);
  expect(prompt).toEqual([{ kind: "text", text: "before" }, { kind: "text", text: "after" }]);
});

test("unavailable page verification does not start a conversation", async () => {
  let runs = 0;
  const answer = { messageID: "page", callID: "call", sha256: "a".repeat(64) };
  const model = createLanguageModel("model", {
    groups: () => [],
    takeInput: () => ({ parts: [{ kind: "text", text: "page text" }], messageIDs: [], pages: [{ answer, partIndex: 0 }] }),
    pageAnswers: async () => { throw new Error("private detail"); },
    run: async () => { runs++; return turn; },
  });
  const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  const reader = stream.getReader();
  const output = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    output.push(next.value);
  }
  expect(runs).toBe(0);
  expect(JSON.stringify(output)).toContain("could not be confirmed");
  expect(JSON.stringify(output)).not.toContain("private detail");
});

test("verification receives the request abort signal and does not start a stopped turn", async () => {
  const controller = new AbortController();
  const answer = { messageID: "page", callID: "call", sha256: "a".repeat(64) };
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let runs = 0;
  const model = createLanguageModel("model", {
    groups: () => [],
    takeInput: () => ({ parts: [{ kind: "text", text: "page" }], messageIDs: [], pages: [{ answer, partIndex: 0 }] }),
    pageAnswers: async (_mode, _session, _answers, callbackSignal) => {
      entered();
      await new Promise<void>((resolve) => callbackSignal!.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("cancelled");
    },
    run: async () => { runs++; return turn; },
  });
  const result = Promise.resolve(model.doStream({
    ...options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }),
    abortSignal: controller.signal,
  }));
  await started;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(runs).toBe(0);
});

test("session cancellation reaches the page claim callback", async () => {
  const answer = { messageID: "page", callID: "call", sha256: "a".repeat(64) };
  let observed = false;
  const model = createLanguageModel("model", {
    groups: () => [],
    takeInput: () => ({ parts: [{ kind: "text", text: "page" }], messageIDs: [], pages: [{ answer, partIndex: 0 }] }),
    pageAnswers: async (mode, _session, _answers, callbackSignal) => {
      if (mode === "verify") return [{ messageID: "page", status: "verified" }];
      await new Promise<void>((resolve) => callbackSignal!.addEventListener("abort", () => { observed = true; resolve(); }, { once: true }));
      throw new Error("cancelled");
    },
    run: async (_request, observer) => {
      const controller = new AbortController();
      const claim = observer.claimPages!(controller.signal);
      controller.abort();
      expect(await claim).toEqual([]);
      return turn;
    },
  });
  const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  const reader = stream.getReader();
  while (!(await reader.read()).done) { /* A stopped claim must not raise a resend error. */ }
  expect(observed).toBe(true);
});

test("a page-only turn does not hand over the ordinary outbox", async () => {
  const answer = { messageID: "page", callID: "call", sha256: "a".repeat(64) };
  let handedOver = 0;
  let sent: readonly PromptPart[] = [];
  const model = createLanguageModel("model", {
    groups: () => [],
    takeInput: () => ({ parts: [{ kind: "text", text: "page answer" }], messageIDs: [], pages: [{ answer, partIndex: 0 }] }),
    beforeSend: async () => { handedOver++; throw new Error("ordinary storage unavailable"); },
    pageAnswers: async (mode) => [{ messageID: "page", status: mode === "verify" ? "verified" : "claimed" }],
    run: async (_request, observer, signal) => { await observer.beforePrompt(); sent = await observer.claimPages!(signal); return turn; },
  });
  const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  const reader = stream.getReader();
  while (!(await reader.read()).done) { /* Drain the stream. */ }
  expect(handedOver).toBe(0);
  expect(sent).toEqual([{ kind: "text", text: "page answer" }]);
});

test("page batches retain successes through verification and claim failures and report once", async () => {
  const answers = Array.from({ length: 151 }, (_, index) => ({ messageID: `m${index}`, callID: `c${index}`, sha256: "a".repeat(64) }));
  const calls: { mode: string; ids: string[] }[] = [];
  let sent: readonly PromptPart[] = [];
  const model = createLanguageModel("model", {
    groups: () => [],
    takeInput: () => ({
      parts: answers.map((answer) => ({ kind: "text" as const, text: answer.messageID })),
      messageIDs: [],
      pages: answers.map((answer, partIndex) => ({ answer, partIndex })),
    }),
    pageAnswers: async (mode, _sessionID, batch) => {
      calls.push({ mode, ids: batch.map((answer) => answer.messageID) });
      if ((mode === "verify" && batch[0]?.messageID === "m50") || (mode === "claim" && batch[0]?.messageID === "m100")) throw new Error("unavailable");
      return batch.map((answer) => ({ messageID: answer.messageID, status: mode === "verify" ? "verified" as const : "claimed" as const }));
    },
    run: async (_request, observer, signal) => { await observer.beforePrompt(); sent = await observer.claimPages!(signal); return turn; },
  });
  const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  const reader = stream.getReader();
  const output = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    output.push(next.value);
  }
  expect(calls.map(({ mode, ids }) => [mode, ids.length, ids[0]])).toEqual([
    ["verify", 50, "m0"], ["verify", 50, "m50"], ["verify", 50, "m100"], ["verify", 1, "m150"],
    ["claim", 50, "m0"], ["claim", 50, "m100"], ["claim", 1, "m150"],
  ]);
  expect(sent).toEqual([...answers.slice(0, 50), answers[150]!].map((answer) => ({ kind: "text", text: answer.messageID })));
  expect(output.filter((part) => part.type === "text-start" && part.id === "page-delivery-notice")).toHaveLength(1);
});

test("renders a tool once and closes text around it", () => {
  const renderer = createRenderer();
  const parts = [
    ...renderer.push({ kind: "message", text: "before" }),
    ...renderer.push({ kind: "tool-call", call: { toolCallId: "1", kind: "read", title: "Read" } }),
    ...renderer.push({ kind: "tool-call-update", call: { toolCallId: "1", name: "changed", status: "completed" } }),
    ...renderer.push({ kind: "tool-call-update", call: { toolCallId: "1", status: "failed" } }),
    ...renderer.push({ kind: "message", text: "after" }), ...renderer.end(),
  ];
  expect(parts.filter((part) => part.type === "tool-call")).toHaveLength(1);
  expect(parts.find((part) => part.type === "tool-call")).toMatchObject({ toolName: "antigravity_read", providerExecuted: true, input: JSON.stringify({ summary: "Read", tool: "changed" }) });
  expect(parts.filter((part) => part.type === "text-start").map((part) => part.id)).toEqual(["text-1", "text-2"]);
  expect(formatToolResult({ toolCallId: "x", toolName: "read", locations: [{ path: "a", line: 2 }], content: [{ type: "diff", path: "a", oldText: "old", newText: "new" }] }, "failed")).toBe("read (failed)\n--- a\n@@ line 1 @@\n-old\n+new");
  expect(formatToolResult({ toolCallId: "x", toolName: "read", title: "x".repeat(21000) }, "completed").length).toBe(20000);
});

test("refuses side requests before invoking the session", async () => {
  let count = 0;
  let takes = 0;
  const run: SessionLayer["run"] = async () => { count++; return turn; };
  const model = createLanguageModel("model", { run, groups: () => [], takeInput: () => { takes++; return { parts: [], messageIDs: [] }; } });
  for (const headers of [{}, { [KIND_HEADER]: "title", [SESSION_HEADER]: "s" }, { [KIND_HEADER]: "compaction", [SESSION_HEADER]: "s" }, { [KIND_HEADER]: "generate", [SESSION_HEADER]: "s" }, { [KIND_HEADER]: "primary" }]) {
    await expect(model.doStream(options(headers))).rejects.toThrow(REFUSAL_MESSAGE);
  }
  expect(count).toBe(0);
  expect(takes).toBe(0);
});

test("only a compaction request consumes its session's recorded refusal", async () => {
  const refusals = new Map([["s", "specific refusal"]]);
  const model = createLanguageModel("model", {
    groups: () => [], run: async () => turn,
    takeCompactionRefusal: (sessionID) => {
      const refusal = refusals.get(sessionID);
      refusals.delete(sessionID);
      return refusal;
    },
  });
  await expect(model.doStream(options({ [KIND_HEADER]: "title", [SESSION_HEADER]: "s" }))).rejects.toThrow(REFUSAL_MESSAGE);
  await expect(model.doStream(options({ [KIND_HEADER]: "compaction", [SESSION_HEADER]: "other" }))).rejects.toThrow(REFUSAL_MESSAGE);
  await expect(model.doStream(options({ [KIND_HEADER]: "compaction", [SESSION_HEADER]: "s" }))).rejects.toThrow("specific refusal");
  await expect(model.doStream(options({ [KIND_HEADER]: "compaction", [SESSION_HEADER]: "s" }))).rejects.toThrow(REFUSAL_MESSAGE);
});

test("stream uses only the one-time submitted input", async () => {
  const submitted: readonly PromptPart[] = [{ kind: "text", text: "hello" }, { kind: "image", data: "QQ==", mimeType: "image/png" }];
  const tokens: [string | undefined, string][] = [];
  let received: readonly PromptPart[] | undefined;
  const model = createLanguageModel("model", {
    groups: () => [],
    takeInput: (token, session) => { tokens.push([token, session]); return { parts: submitted, messageIDs: ["first"] }; },
    run: async (request) => { received = request.prompt; return turn; },
  });
  const request = { ...options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }), providerOptions: { antigravity: { [INPUT_OPTION]: "token" } } };
  request.prompt.push({ role: "user", content: [{ type: "text", text: "LEAK" }] });
  const { stream } = await model.doStream(request);
  const reader = stream.getReader();
  while (!(await reader.read()).done) { /* Drain the stream. */ }
  expect(tokens).toEqual([["token", "s"]]);
  expect(received).toBe(submitted);
  expect(received).toEqual(submitted);
});

test("missing or empty submitted input returns a notice without running", async () => {
  for (const [header, value] of [["token", undefined], ["token", { parts: [], messageIDs: ["empty"] }], [undefined, undefined]] as const) {
    const tokens: (string | undefined)[] = [];
    let runs = 0;
    const model = createLanguageModel("model", {
      groups: () => { throw new Error("groups must not be read"); },
      takeInput: (token) => { tokens.push(token); return value; },
      carriedContextTokens: () => 42,
      run: async () => { runs++; return turn; },
    });
    const headers: Record<string, string> = { [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" };
    const request = { ...options(headers), providerOptions: { antigravity: header === undefined ? {} : { [INPUT_OPTION]: header } } };
    const { stream } = await model.doStream(request);
    const reader = stream.getReader();
    const parts = [];
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      parts.push(result.value);
    }
    expect(tokens).toEqual([header]);
    expect(runs).toBe(0);
    expect(parts.map((part) => part.type)).toEqual(["stream-start", "text-start", "text-delta", "text-end", "finish"]);
    expect(parts[2]).toMatchObject({ type: "text-delta", delta: NO_INPUT_NOTICE });
    expect(parts[4]).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "no_user_input" }, usage: toUsage({ stopReason: "no_user_input", usage: undefined, contextTokens: 42 }) });
  }
});

test("token belongs to provider options and requires a named agent", async () => {
  const seen: [string | undefined, string][] = [];
  let runs = 0;
  const model = createLanguageModel("m", {
    groups: () => [],
    takeInput: (token, session) => { seen.push([token, session]); return { parts: [], messageIDs: [] }; },
    run: async () => { runs++; return turn; },
  });
  for (const agent of [undefined, ""]) {
    const request = options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" });
    if (agent === undefined) delete request.headers?.[AGENT_HEADER];
    else if (request.headers) request.headers[AGENT_HEADER] = agent;
    await expect(model.doStream(request)).rejects.toThrow(MISSING_AGENT_MESSAGE);
  }
  expect(seen).toEqual([]);
  expect(runs).toBe(0);
  for (const value of [42, undefined]) {
    const request = options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s", "x-openchamber-antigravity-input": "old-token" });
    const providerOptions = { antigravity: value === undefined ? {} : { [INPUT_OPTION]: value } };
    const { stream } = await model.doStream({ ...request, providerOptions });
    await stream.cancel();
  }
  expect(seen).toEqual([[undefined, "s"], [undefined, "s"]]);
});

test("diffs preserve final-newline changes and normalize CRLF", () => {
  const diff = (oldText: string, newText: string): string => formatToolResult({ toolCallId: "x", toolName: "edit", content: [{ type: "diff", path: "a", oldText, newText }] }, "completed");
  expect(diff("a", "a\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n(final newline added)");
  expect(diff("a\n", "a")).toBe("edit\n--- a\n@@ line 1 @@\n a\n(final newline removed)");
  expect(diff("a\nb\nc\n", "a\nB\nc\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n-b\n+B\n c");
  expect(diff("a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n-b\n+B\n c");
  expect(diff("a\nb\nc", "a\nB\nc")).toBe("edit\n--- a\n@@ line 1 @@\n a\n-b\n+B\n c");
  expect(diff("a\nb", "A\nb")).toBe("edit\n--- a\n@@ line 1 @@\n-a\n+A\n b");
  expect(diff("a\nb", "a\nB")).toBe("edit\n--- a\n@@ line 1 @@\n a\n-b\n+B");
  expect(diff("a", "b\n")).toBe("edit\n--- a\n@@ line 1 @@\n-a\n+b\n(final newline added)");
  expect(diff("", "a")).toBe("edit\n--- a\n@@ line 1 @@\n+a");
  expect(diff("a\n\n", "a\nb\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n-\n+b");
  expect(diff("a\n", "a\n\n\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n+\n+");
  expect(diff("a\n\n\n", "a\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n-\n-");
  expect(diff("a", "a\n\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n+\n(final newline added)");
  expect(diff("a\n\n", "a\n\n\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n \n+");
  expect(diff("a\n\n\n", "a\n\n")).toBe("edit\n--- a\n@@ line 1 @@\n a\n \n-");
});

test("beforeSend runs only when the session reaches beforePrompt", async () => {
  const sessions: [string, readonly string[]][] = [];
  const beforeSend = async (sessionID: string, ids: readonly string[]): Promise<void> => { sessions.push([sessionID, ids]); };
  const headers = { [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" };
  const send = createLanguageModel("m", { groups: () => [], beforeSend, run: async (_request, observer) => { await observer.beforePrompt(); return turn; } });
  const { stream } = await send.doStream(options(headers));
  const reader = stream.getReader();
  while (!(await reader.read()).done) { /* Drain the stream. */ }
  expect(sessions).toEqual([["s", ["id"]]]);
  const noHook = createLanguageModel("m", { groups: () => [], beforeSend, run: async () => turn });
  const completed = await noHook.doStream(options(headers));
  const completedReader = completed.stream.getReader();
  while (!(await completedReader.read()).done) { /* Drain the stream. */ }
  const noInput = createLanguageModel("m", { groups: () => [], beforeSend, takeInput: () => ({ parts: [], messageIDs: ["empty"] }), run: async () => turn });
  const empty = await noInput.doStream(options(headers));
  await empty.stream.cancel();
  await expect(send.doStream(options({ [KIND_HEADER]: "title", [SESSION_HEADER]: "s" }))).rejects.toThrow(REFUSAL_MESSAGE);
  expect(sessions).toEqual([["s", ["id"]]]);
});

test("concurrent streams retain their own message IDs in reverse send order", async () => {
  const inputs: Record<string, SubmittedInput> = {
    first: { parts: [{ kind: "text", text: "first" }], messageIDs: ["one", "two"] },
    second: { parts: [{ kind: "text", text: "second" }], messageIDs: ["three"] },
  };
  const observers: TurnObserver[] = [];
  const delivered: [string, readonly string[]][] = [];
  const model = createLanguageModel("m", {
    groups: () => [],
    takeInput: (token) => token ? inputs[token] : undefined,
    beforeSend: async (session, ids) => { delivered.push([session, ids]); },
    run: async (_request, observer) => { observers.push(observer); return turn; },
  });
  for (const token of ["first", "second"]) {
    const request = { ...options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "same" }), providerOptions: { antigravity: { [INPUT_OPTION]: token } } };
    const { stream } = await model.doStream(request);
    const reader = stream.getReader();
    while (!(await reader.read()).done) { /* Drain the stream. */ }
  }
  await observers[1]!.beforePrompt();
  await observers[0]!.beforePrompt();
  expect(delivered).toEqual([["same", ["three"]], ["same", ["one", "two"]]]);
});

test("MCP guidance follows the active native turn and stays out of user prompts", async () => {
  const guidance = { servers: [{ name: "fixture", instructions: "Look up a symbol", tools: ["fixture_lookup"] }] };
  const seen: unknown[] = [];
  const model = createLanguageModel("m", {
    groups: () => [],
    takeInput: token => ({
      parts: [{ kind: "text", text: "hello" }], messageIDs: ["id"], ...(token === "first" ? { guidance: () => guidance } : {}),
    }),
    run: async request => {
      seen.push(request.native?.guidance);
      expect(request.prompt).toEqual([{ kind: "text", text: "hello" }]);
      return turn;
    },
  });
  for (const token of ["first", "second"]) {
    const input = options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" });
    input.providerOptions = { antigravity: { [INPUT_OPTION]: token } };
    input.tools = [{ type: "function", name: "fixture_lookup", inputSchema: { type: "object" } }];
    Object.defineProperty(input, Symbol.for("@opencode/plugin/tool-settlement"), { value: true });
    const reader = (await model.doStream(input)).stream.getReader();
    while (!(await reader.read()).done) { /* Drain the stream. */ }
  }
  expect(seen).toEqual([guidance, undefined]);
});

test("only a capable host gets native calls, with text closed before the tool", async () => {
  const seen: string[][] = [];
  const model = createLanguageModel("m", {
    groups: () => [],
    run: async (request, observer) => {
      seen.push(request.native?.tools.map(tool => tool.name) ?? []);
      observer.onUpdate({ kind: "message", text: "before" });
      request.native?.emit({ type: "tool-call", toolCallId: "one", toolName: "shell", input: "{}" });
      observer.onUpdate({ kind: "message", text: "after" });
      return turn;
    },
  });
  for (const capable of [false, true]) {
    const input = options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" });
    input.tools = [{ type: "function", name: "shell", inputSchema: { type: "object" } }];
    if (capable) Object.defineProperty(input, Symbol.for("@opencode/plugin/tool-settlement"), { value: true });
    const reader = (await model.doStream(input)).stream.getReader();
    const types: string[] = [];
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      types.push(item.value.type);
    }
    if (capable) expect(types.slice(3, 6)).toEqual(["text-end", "tool-call", "text-start"]);
    else expect(types).not.toContain("tool-call");
  }
  expect(seen).toEqual([[], ["shell"]]);
});

test("plan snapshots render once as native tasks or read-only text", () => {
  const entries = [{ content: "Inspect", status: "in_progress", priority: "high" }] as const;
  for (const enabled of [false, true]) {
    const renderer = createRenderer(undefined, enabled);
    const parts = renderer.push({ kind: "plan", entries });
    expect(renderer.push({ kind: "plan", entries })).toEqual([]);
    if (enabled) {
      expect(parts).toContainEqual(expect.objectContaining({ type: "tool-call", toolName: "todowrite", providerExecuted: true }));
      expect(parts).toContainEqual(expect.objectContaining({ type: "tool-result", toolName: "todowrite" }));
      const call = parts.find((part) => part.type === "tool-call");
      const result = parts.find((part) => part.type === "tool-result");
      if (call?.type !== "tool-call" || result?.type !== "tool-result") throw new Error("Missing plan pair");
      expect(JSON.parse(call.input)).toEqual({ todos: [{ content: "Inspect", status: "in_progress" }] });
      expect(result.toolCallId).toBe(call.toolCallId);
    } else {
      expect(parts.some((part) => part.type === "tool-call")).toBe(false);
      expect(parts.some((part) => part.type === "text-delta" && part.delta.includes("Inspect"))).toBe(true);
    }
    const changed = renderer.push({ kind: "plan", entries: [{ ...entries[0], status: "completed" }] });
    expect(changed.length).toBeGreaterThan(0);
    if (enabled) {
      const first = parts.find((part) => part.type === "tool-call");
      const second = changed.find((part) => part.type === "tool-call");
      if (first?.type !== "tool-call" || second?.type !== "tool-call") throw new Error("Missing plan calls");
      expect(second.toolCallId).not.toBe(first.toolCallId);
    }
  }
});

test("plan fallback presents readable statuses and an explicit clear", () => {
  const renderer = createRenderer();
  const parts = renderer.push({ kind: "plan", entries: [
    { content: "First", status: "pending", priority: "low" },
    { content: "Second", status: "in_progress", priority: "high" },
    { content: "Third", status: "completed", priority: "medium" },
  ] });
  expect(parts.find((part) => part.type === "text-delta")).toMatchObject({
    delta: "Plan:\n- Pending: First\n- In progress: Second\n- Completed: Third",
  });
  expect(renderer.push({ kind: "plan", entries: [] }).find((part) => part.type === "text-delta")).toMatchObject({
    delta: "Plan cleared.",
  });
});

test("aborting while todo permission is pending stops the request", async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let release!: (allowed: boolean) => void;
  const permission = new Promise<boolean>((resolve) => { release = resolve; });
  let runs = 0;
  const model = createLanguageModel("m", {
    groups: () => [],
    canShowTodos: async () => { entered(); return permission; },
    run: async () => { runs++; return turn; },
  });
  const input = options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" });
  input.tools = [{ type: "function", name: "todowrite", inputSchema: { type: "object" } }];
  input.abortSignal = controller.signal;
  const pending = Promise.resolve(model.doStream(input));
  await started;
  controller.abort();
  const result = await Promise.race([
    pending.then(() => "resolved", (error: unknown) => error instanceof Error ? error.name : "error"),
    new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 100)),
  ]);
  release(false);
  await pending.catch(() => {});
  expect(result).toBe("AbortError");
  expect(runs).toBe(0);
});

test("native plan output requires both the offered tool and permission", async () => {
  for (const [offered, allowed] of [[false, true], [true, false], [true, true], [true, undefined], [true, "error"]] as const) {
    const model = createLanguageModel("m", {
      groups: () => [],
      ...(allowed === undefined ? {} : { canShowTodos: async (agent: string, sessionID: string) => {
        expect([agent, sessionID]).toEqual(["build", "s"]);
        if (allowed === "error") throw new Error("private");
        return allowed;
      } }),
      run: async (_request, observer) => {
        observer.onUpdate({ kind: "plan", entries: [{ content: "Inspect", status: "pending", priority: "medium" }] });
        return turn;
      },
    });
    const input = options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" });
    if (offered) input.tools = [{ type: "function", name: "todowrite", inputSchema: { type: "object" } }];
    const reader = (await model.doStream(input)).stream.getReader();
    const parts = [];
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      parts.push(item.value);
    }
    expect(parts.some((part) => part.type === "tool-call" && part.toolName === "todowrite")).toBe(offered && allowed === true);
    if (!offered || allowed !== true) expect(parts.some((part) => part.type === "text-delta" && part.delta.includes("Inspect"))).toBe(true);
  }
});

test("delivery recording failure errors the stream with the same object", async () => {
  const error = new DeliveryNotRecorded();
  const model = createLanguageModel("m", {
    groups: () => [],
    beforeSend: async () => { throw error; },
    run: async (_request, observer) => { await observer.beforePrompt(); return turn; },
  });
  const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  const reader = stream.getReader();
  const drain = async (): Promise<void> => { while (!(await reader.read()).done) { /* Drain until failure. */ } };
  await expect(drain()).rejects.toBe(error);
});

test("stream errors retain identity and cancellation aborts the run", async () => {
  const error = new Error("failure");
  const model = createLanguageModel("model", { groups: () => [], run: async () => { throw error; } });
  const result = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  const reader = result.stream.getReader();
  await reader.read();
  await expect(reader.read()).rejects.toBe(error);
  let signal: AbortSignal | undefined;
  const waiting = createLanguageModel("model", { groups: () => [], run: async (_request, _observer, runSignal) => { signal = runSignal; return new Promise(() => {}); } });
  const stream = await waiting.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  await Promise.resolve();
  await stream.stream.cancel();
  expect(signal?.aborted).toBe(true);
});

test("reasoning, failure and incomplete tools close correctly", () => {
  const renderer = createRenderer();
  expect(renderer.push({ kind: "thought", text: "thinking" }).map((part) => part.type)).toEqual(["reasoning-start", "reasoning-delta"]);
  expect(renderer.push({ kind: "message", text: "answer" }).map((part) => part.type)).toEqual(["reasoning-end", "text-start", "text-delta"]);
  renderer.push({ kind: "tool-call", call: { toolCallId: "failed", name: "run", status: "pending" } });
  const failed = renderer.push({ kind: "tool-call-update", call: { toolCallId: "failed", status: "failed" } });
  expect(failed.find((part) => part.type === "tool-result")).toMatchObject({ isError: true, result: "run (failed)" });
  renderer.push({ kind: "tool-call", call: { toolCallId: "unfinished", name: "read" } });
  expect(renderer.end().find((part) => part.type === "tool-result")).toMatchObject({ isError: true, result: "read (stopped when the turn ended)" });
});

test("settled tool inputs carry one-line summaries and original details", () => {
  const input = (call: import("../src/plugin/types.js").ToolCallReport, directory = "/project") => {
    const parts = createRenderer(directory).push({ kind: "tool-call", call: { ...call, status: "completed" } });
    const part = parts.find((value) => value.type === "tool-call");
    if (!part || part.type !== "tool-call") throw new Error("Missing tool call");
    return JSON.parse(part.input);
  };
  const base = { toolCallId: "x" };
  expect(input({ ...base, kind: "execute", name: "run", rawInput: { command: "echo\n  hello" } })).toEqual({ summary: "echo hello", tool: "run", arguments: { command: "echo\n  hello" } });
  expect(input({ ...base, kind: "execute", rawInput: { command: ["echo", "hello"] } })).toEqual({ summary: "echo hello", arguments: { command: ["echo", "hello"] } });
  expect(input({ ...base, kind: "read", locations: [{ path: "/project/src/a", line: 7 }] })).toEqual({ summary: `${join("src", "a")}:7` });
  expect(input({ ...base, kind: "edit", locations: [{ path: "/project-other/a" }] })).toEqual({ summary: "/project-other/a" });
  expect(input({ ...base, kind: "search", title: "Find it" })).toEqual({ summary: "Find it" });
  expect(input({ ...base, name: "cli" })).toEqual({ summary: "cli", tool: "cli" });
  expect(input(base)).toEqual({ summary: "" });
  for (const [kind, title] of [["think", " Thinking "], ["think", "Thinking…"], ["think", "Thinking..."], ["switch_mode", "Switching Mode"], ["other", "TOOL"], ["other", "other"]] as const) {
    expect(input({ ...base, kind, title })).toEqual({ summary: "" });
  }
  expect(input({ ...base, kind: "execute", title: "Run it", rawInput: { command: " \n\t " } })).toEqual({ summary: "Run it", arguments: { command: " \n\t " } });
  expect(input({ ...base, kind: "execute", rawInput: { command: "echo a\\\n  b" } })).toEqual({ summary: "echo a b", arguments: { command: "echo a\\\n  b" } });
  expect(input({ ...base, kind: "execute", rawInput: { command: "echo a\u2028b" } })).toEqual({ summary: "echo a b", arguments: { command: "echo a\u2028b" } });
  expect(input({ ...base, kind: "execute", rawInput: { command: " ".repeat(100_000) } }).summary.length).toBeLessThanOrEqual(500);
  expect(input({ ...base, title: "x".repeat(501) }).summary).toBe("x".repeat(500));
  const renderer = createRenderer();
  renderer.push({ kind: "tool-call", call: { ...base, name: "file" } });
  const settled = renderer.push({ kind: "tool-call-update", call: { ...base, kind: "read", locations: [{ path: "/project/a" }], status: "completed" } });
  expect(settled.find((part) => part.type === "tool-call")).toMatchObject({ toolName: "antigravity_read", input: JSON.stringify({ summary: "/project/a", tool: "file" }) });
});

test("fresh conversation notice requires earlier history", async () => {
  for (const [state, history, expected] of [["fresh", true, true], ["fresh", false, false], ["resumed", true, false], ["continued", true, false]] as const) {
    const model = createLanguageModel("m", { groups: () => [], run: async (_request, observer) => { observer.onConversation(state); observer.onUpdate({ kind: "message", text: "answer" }); return turn; } });
    const base = options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" });
    const input: LanguageModelV3CallOptions = { ...base, prompt: history ? [{ role: "assistant", content: [{ type: "text", text: "old" }] }, ...base.prompt] : base.prompt };
    const { stream } = await model.doStream(input);
    const parts = [];
    const reader = stream.getReader();
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      parts.push(result.value);
    }
    expect(parts.some((part) => part.type === "text-delta" && part.delta.includes(FRESH_NOTICE))).toBe(expected);
  }
});

test("partial history chooses the notice according to what was included", async () => {
  for (const [state, includes, partial, expected] of [
    ["fresh", true, true, PARTIAL_NOTICE],
    ["continued", true, true, PARTIAL_NOTICE],
    ["fresh", false, true, FRESH_NOTICE],
    ["continued", false, true, PARTIAL_NOTICE],
    ["resumed", false, true, PARTIAL_NOTICE],
    ["fresh", true, false, undefined],
  ] as const) {
    const model = createLanguageModel("m", { groups: () => [], run: async (_request, observer) => {
      observer.onConversation(state, includes, partial);
      observer.onUpdate({ kind: "message", text: "answer" });
      return turn;
    } });
    const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
    const parts = await Array.fromAsync(stream);
    const notices = parts.filter(part => part.type === "text-delta").map(part => part.delta).join("");
    expect(notices.includes(PARTIAL_NOTICE)).toBe(expected === PARTIAL_NOTICE);
    expect(notices.includes(FRESH_NOTICE)).toBe(expected === FRESH_NOTICE);
  }
});

test("external abort reaches the session", async () => {
  const abort = new AbortController();
  let signal: AbortSignal | undefined;
  const model = createLanguageModel("m", { groups: () => [], run: async (_request, _observer, value) => { signal = value; return new Promise(() => {}); } });
  const { stream } = await model.doStream({ ...options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }), abortSignal: abort.signal });
  await Promise.resolve();
  abort.abort();
  expect(signal?.aborted).toBe(true);
  await stream.cancel();
});

test("finish reasons and usage are mapped completely", () => {
  for (const [raw, unified] of [["end_turn", "stop"], ["max_tokens", "length"], ["max_turn_requests", "length"], ["refusal", "content-filter"], ["unknown", "other"]] as const) {
    expect(toFinishReason(raw)).toEqual({ raw, unified });
  }
  expect(toUsage(turn)).toEqual({ inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 2, reasoning: 3 } });
  expect(toUsage({ stopReason: "end_turn", contextTokens: undefined, usage: undefined })).toEqual({ inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } });
});

test("stream passes the selected slug to the session", async () => {
  const groups = groupModels([{ slug: "model-low", name: "Model (Low)" }, { slug: "model-high", name: "Model (High)" }]);
  for (const [id, settings, expected] of [
    ["model", { slug: "model-low", effort: "high" }, "model-low"],
    ["model", { effort: "low" }, "model-low"],
    ["unknown", { slug: "custom" }, "custom"],
    ["unknown", { slug: 42, [INPUT_OPTION]: "token" }, "unknown"],
    ["unknown", {}, "unknown"],
  ] as const) {
    let slug: string | undefined;
    const model = createLanguageModel(id, { groups: () => groups, run: async (request) => { slug = request.slug; return turn; } });
    const { stream } = await model.doStream({ ...options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }), providerOptions: { antigravity: settings } });
    const reader = stream.getReader();
    while (!(await reader.read()).done) { /* Drain the stream. */ }
    expect(slug).toBe(expected);
  }
});

test("tool result cap and renderer settlement boundaries", () => {
  const base = { toolCallId: "1", toolName: "read" };
  expect(formatToolResult({ ...base, title: "x".repeat(20000) }, "completed")).toBe("x".repeat(20000));
  const clipped = formatToolResult({ ...base, title: "x".repeat(20001) }, "completed");
  expect(clipped).toHaveLength(20000);
  expect(clipped.endsWith("\n[Output cut at 20,000 characters]")).toBe(true);
  const renderer = createRenderer();
  renderer.push({ kind: "tool-call", call: { toolCallId: "1", status: "completed" } });
  expect(renderer.push({ kind: "tool-call-update", call: { toolCallId: "1", status: "failed" } })).toEqual([]);
  expect(renderer.end()).toEqual([]);
  expect(renderer.end()).toEqual([]);
});

test("tool results use compact diff, commands and bounded output", () => {
  const call = { toolCallId: "x", toolName: "edit", title: "Edit a", locations: [{ path: "a" }, { path: "b", line: 3 }], content: [{ type: "diff" as const, path: "a", oldText: "one\ntwo\nold\nfour\nfive", newText: "one\ntwo\nnew\nfour\nfive" }] };
  expect(formatToolResult(call, "completed")).toBe("Edit a\nb:3\n--- a\n@@ line 1 @@\n one\n two\n-old\n+new\n four\n five");
  expect(formatToolResult({ toolCallId: "x", toolName: "shell", kind: "execute", rawInput: { command: ["ls", "-l"] }, title: "List" }, "completed")).toBe("List\n$ ls -l");
  expect(formatToolResult({ toolCallId: "x", toolName: "shell", kind: "execute", rawInput: { command: "ls -l" }, title: "Run ls -l" }, "completed")).toBe("Run ls -l");
  expect(formatToolResult({ toolCallId: "x", toolName: "edit", content: [{ type: "diff", path: "a", oldText: null, newText: "new" }] }, "completed")).toBe("edit\nCreated a\nnew");
  expect(formatToolResult({ toolCallId: "x", toolName: "edit", content: [{ type: "diff", path: "a", oldText: "same", newText: "same" }] }, "completed")).toBe("edit\n--- a\n(no changes)");
  expect(formatToolResult({ toolCallId: "x", toolName: "edit", content: [{ type: "diff", path: "a", oldText: "1\n2\n3\n4\n5\nold\n7\n8\n9\n10\n11", newText: "1\n2\n3\n4\n5\nnew\n7\n8\n9\n10\n11" }] }, "completed")).toBe("edit\n--- a\n@@ line 3 @@\n 3\n 4\n 5\n-old\n+new\n 7\n 8\n 9");
  const large = "x\n".repeat(200_000);
  expect(formatToolResult({ toolCallId: "x", toolName: "edit", content: [{ type: "diff", path: "a", oldText: large, newText: "y\n".repeat(200_000) }] }, "completed").length).toBeLessThanOrEqual(20000);
  expect(formatToolResult({ toolCallId: "x", toolName: "read", content: [{ type: "text", text: "x".repeat(5_000_000) }] }, "completed").length).toBeLessThanOrEqual(20000);
});

test("tool results show paths relative to the directory and fall back to the CLI tool name", () => {
  const inside = join("/project", "src", "a");
  const changed = join("/project", "src", "b");
  const call = { toolCallId: "x", toolName: "edit", locations: [{ path: inside, line: 7 }], content: [{ type: "diff" as const, path: changed, oldText: "a", newText: "b" }] };
  expect(formatToolResult(call, "completed", "/project")).toBe(`edit\n${join("src", "a")}:7\n--- ${join("src", "b")}\n@@ line 1 @@\n-a\n+b`);
  expect(formatToolResult({ toolCallId: "x", toolName: "edit", content: [{ type: "diff", path: changed, oldText: null, newText: "new" }] }, "completed", "/project")).toBe(`edit\nCreated ${join("src", "b")}\nnew`);
  expect(formatToolResult({ toolCallId: "x", toolName: "edit", content: [{ type: "diff", path: "/project-other/a", oldText: null, newText: "new" }] }, "completed", "/project")).toBe("edit\nCreated /project-other/a\nnew");
  expect(formatToolResult({ toolCallId: "x", toolName: "antigravity_read", name: "read_file", title: "" }, "completed")).toBe("read_file");
});

test("declined permission finishes quietly", async () => {
  const model = createLanguageModel("m", { groups: () => [], carriedContextTokens: () => 42, run: async () => { throw new TurnDeclined(); } });
  const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
  const reader = stream.getReader();
  const parts = [];
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    parts.push(item.value);
  }
  expect(parts).toContainEqual({ type: "text-delta", id: "declined-notice", delta: "_Stopped because a permission request was declined._" });
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "permission_declined" }, usage: { inputTokens: { total: 42 } } });
});

test("a renderer exception errors the stream during update and finalization", async () => {
  const renderer = createRenderer();
  const cyclicInput: Record<string, unknown> = {};
  cyclicInput.self = cyclicInput;
  expect(() => renderer.push({ kind: "tool-call", call: { toolCallId: "retry", rawInput: cyclicInput, status: "completed" } })).toThrow();
  delete cyclicInput.self;
  expect(renderer.end().filter((part) => part.type === "tool-call")).toHaveLength(1);
  for (const settle of [true, false]) {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const model = createLanguageModel("m", { groups: () => [], run: async (_request, observer) => {
      observer.onUpdate({ kind: "tool-call", call: { toolCallId: "x", rawInput: cyclic, status: settle ? "completed" : "pending" } });
      return turn;
    } });
    const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
    const reader = stream.getReader();
    const drain = async (): Promise<void> => {
      while (!(await reader.read()).done) { /* Drain until the renderer fails. */ }
    };
    await expect(drain()).rejects.toBeInstanceOf(TypeError);
  }
});

test("cancelled streams ignore late updates, resolution and rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown): void => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const outcome of ["resolve", "reject"] as const) {
      let resolve!: (value: TurnResult) => void;
      let reject!: (error: Error) => void;
      let observer!: TurnObserver;
      let signal!: AbortSignal;
      const pending = new Promise<TurnResult>((accept, fail) => { resolve = accept; reject = fail; });
      const model = createLanguageModel("m", { groups: () => [], run: (_request, value, abortSignal) => {
        observer = value;
        signal = abortSignal;
        return pending;
      } });
      const { stream } = await model.doStream(options({ [KIND_HEADER]: "primary", [SESSION_HEADER]: "s" }));
      const reader = stream.getReader();
      expect((await reader.read()).value?.type).toBe("stream-start");
      await reader.cancel();
      expect(signal.aborted).toBe(true);
      observer.onConversation("fresh");
      observer.onUpdate({ kind: "message", text: "late" });
      if (outcome === "resolve") resolve(turn);
      else reject(new Error("late rejection"));
      await new Promise<void>((done) => setTimeout(done, 0));
      expect(await reader.read()).toEqual({ done: true, value: undefined });
    }
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

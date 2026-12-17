#!/usr/bin/env bun
/*
 * Prompt keywords: [tool], [edit], [fail-tool], [open-tool],
 * [permission:<kind>], [permission-no-once], [slow], [ignore-cancel],
 * [permission-withdraw], [permission-then-die], [bad-number], [bad-usage],
 * [die], [spawn-child], [usage:<used>/<size>], [no-usage]. Other text is echoed with the current model.
 * FAKE_AGY_LOG receives request records and startup argument/environment names.
 * FAKE_AGY_STATE persists known session ids across processes.
 * FAKE_AGY_MODE selects silent-init, exit-init, auth-init, silent-new, close-stdout, http-only, or embedded-context.
 * [bad-update] emits a malformed notification containing SECRET-PAYLOAD.
 */
import { AgentSideConnection, ndJsonStream, RequestError } from "@agentclientprotocol/sdk";
import type { Agent, PromptRequest, SessionUpdate, ToolKind } from "@agentclientprotocol/sdk";
import { appendFileSync, createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";

const logPath = process.env.FAKE_AGY_LOG;
const statePath = process.env.FAKE_AGY_STATE;
// Bun duplicates fd 1 when process.stdout is used. Own fd 1 directly in the EOF test.
const stdout = process.env.FAKE_AGY_MODE === "close-stdout" ? createWriteStream("", { fd: 1 }) : process.stdout;
function log(method: string, params: unknown): void {
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ method, params })}\n`);
}
function loadSessions(): string[] {
  if (!statePath) return [];
  try {
    const value: unknown = JSON.parse(readFileSync(statePath, "utf8"));
    return Array.isArray(value) ? value.filter((entry: unknown): entry is string => typeof entry === "string") : [];
  } catch { return []; }
}
const sessions = new Set(loadSessions());
const models = {
  availableModels: [
    { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
    { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  ],
  currentModelId: "gemini-4-neon-high",
};
const selected = new Map<string, string>();
const cancellations = new Map<string, () => void>();
const directories = new Map<string, string>();
const steering = new Map<string, (reason: "end_turn" | "cancelled") => void>();
const rejectSteering = new Map<string, () => void>();
const steeringDrains = new Map<string, () => void>();
log("startup", { pid: process.pid, argv: process.argv.slice(2), envNames: Object.keys(process.env) });

const agent = (connection: AgentSideConnection): Agent => {
  const update = (sessionId: string, value: SessionUpdate): Promise<void> => connection.sessionUpdate({ sessionId, update: value });
  const message = (sessionId: string, text: string): Promise<void> => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  async function prompt(params: PromptRequest) {
    log("session/prompt", params);
    const { sessionId } = params;
    const text = params.prompt.filter((part) => part.type === "text").map((part) => part.text).join(" ");
    if (process.env.FAKE_AGY_MODE === "steer" && text === "hold for steering") {
      return await new Promise<{ stopReason: "end_turn" | "cancelled" }>((resolve) => {
        const finish = (stopReason: "end_turn" | "cancelled") => {
          clearTimeout(timer);
          steering.delete(sessionId);
          cancellations.delete(sessionId);
          resolve({ stopReason });
        };
        const timer = setTimeout(() => finish("end_turn"), 10_000);
        steering.set(sessionId, finish);
        cancellations.set(sessionId, () => finish("cancelled"));
        void message(sessionId, "ready for steering");
      });
    }
    if (process.env.FAKE_AGY_MODE === "steer" && text === "redirect to bravo" && steering.has(sessionId)) {
      await message(sessionId, text);
      steering.get(sessionId)?.("end_turn");
      return { stopReason: "end_turn" as const };
    }
    if (process.env.FAKE_AGY_MODE === "steer" && (text === "[steer-many]" || text === "[steer-usage]" || text === "[steer-ignore]" || text === "[steer-reject]")) {
      return await new Promise<{ stopReason: "end_turn" | "cancelled"; usage?: { totalTokens: number; inputTokens: number; outputTokens: number; thoughtTokens: number } }>((resolve, reject) => {
        const finish = (stopReason: "end_turn" | "cancelled") => {
          steering.delete(sessionId);
          rejectSteering.delete(sessionId);
          cancellations.delete(sessionId);
          resolve({ stopReason, ...(text === "[steer-usage]" ? { usage: { totalTokens: 16, inputTokens: 10, outputTokens: 6, thoughtTokens: 2 } } : {}) });
        };
        steering.set(sessionId, finish);
        if (text === "[steer-reject]") rejectSteering.set(sessionId, () => { steering.delete(sessionId); rejectSteering.delete(sessionId); reject(new Error("original failed")); });
        cancellations.set(sessionId, () => { if (text !== "[steer-ignore]") finish("cancelled"); });
        void message(sessionId, "ready for many");
      });
    }
    if (process.env.FAKE_AGY_MODE === "steer" && text.startsWith("[steer:") && steering.has(sessionId)) {
      if (text === "[steer:hang]") return await new Promise<never>(() => {});
      if (text === "[steer:drain]") {
        return await new Promise<{ stopReason: "cancelled" }>((resolve) => {
          steeringDrains.set(sessionId, () => {
            steeringDrains.delete(sessionId);
            void message(sessionId, "steer drained").then(() => resolve({ stopReason: "cancelled" }));
          });
        });
      }
      if (text === "[steer:reject-original]") { rejectSteering.get(sessionId)?.(); return { stopReason: "end_turn" as const }; }
      if (text === "[steer:fail]") throw new Error("steering failed");
      if (text === "[steer:late-refusal]") {
        steering.get(sessionId)?.("end_turn");
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        return { stopReason: "refusal" as const };
      }
      if (text === "[steer:refusal]" || text === "[steer:cancelled]" || text === "[steer:max_tokens]") {
        setTimeout(() => steering.get(sessionId)?.("end_turn"), 100);
        return { stopReason: text.slice(7, -1) as "refusal" | "cancelled" | "max_tokens" };
      }
      if (text === "[steer:usage]") {
        steering.get(sessionId)?.("end_turn");
        return { stopReason: "end_turn" as const, usage: { totalTokens: 18, inputTokens: 10, outputTokens: 8, thoughtTokens: 1 } };
      }
      if (text === "[steer:third]") steering.get(sessionId)?.("end_turn");
      await new Promise<void>((resolve) => setTimeout(resolve, text === "[steer:first]" ? 80 : 10));
      await message(sessionId, text);
      return { stopReason: "end_turn" as const };
    }
    if (text.includes("[permission-mcp]")) {
      const args = { Arguments: {}, ServerName: "opencode", ToolName: "demo_marker" };
      const toolCall = {
        sessionUpdate: "tool_call", toolCallId: "call_mcp", name: "call_mcp_tool",
        args: text.includes("[conflict]") ? { ...args, CommandLine: "unexpected" } : args,
        status: "pending" as const, kind: "execute" as const, title: "MCP Tool demo_marker", rawInput: args,
      };
      const answer = await connection.requestPermission({
        sessionId, toolCall,
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
      });
      log("permission-response", answer.outcome);
      return { stopReason: "end_turn" as const };
    }
    const read = text.match(/\[agy-read:([^\]]+)\]/);
    const run = text.match(/\[agy-run:([^\]]+)\]/);
    if (read || run) {
      const path = read ? resolve(directories.get(sessionId) ?? ".", read[1]!) : undefined;
      const command = run?.[1];
      const args = path ? { Path: path } : { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary: command };
      const toolCall = {
        toolCallId: randomUUID(),
        name: path ? "read_file" : "run_command",
        kind: path ? "read" as const : "execute" as const,
        title: path ? `File ${read![1]}` : command!,
        rawInput: args,
        args,
        ...(path ? { locations: [{ path }] } : {}),
      };
      await update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "pending" });
      const answer = await connection.requestPermission({
        sessionId, toolCall,
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
      });
      log("permission-response", answer.outcome);
      const allowed = answer.outcome.outcome === "selected" && answer.outcome.optionId === "allow";
      let contents = "missing";
      if (path && allowed) {
        try { contents = readFileSync(path, "utf8"); } catch { /* Missing fixture file. */ }
      }
      await update(sessionId, {
        sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId,
        status: allowed ? "completed" : "failed",
        ...(path && allowed ? { content: [{ type: "content" as const, content: { type: "text" as const, text: contents } }] } : {}),
      });
      if (allowed) await message(sessionId, "permission: allow_once");
      return { stopReason: "end_turn" as const };
    }
    if (text.includes("[permission-withdraw]") || text.includes("[permission-then-die]")) {
      const controller = new AbortController();
      const pending = connection.request("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "withdraw", kind: "execute", title: "Run", rawInput: { command: "echo hi" } },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      }, { cancellationSignal: controller.signal }).catch(() => undefined);
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      if (text.includes("[permission-then-die]")) process.exit(1);
      controller.abort();
      const response = await pending;
      if (response) log("permission-response", response.outcome);
      await message(sessionId, "permission: withdrawn");
    }
    if (text.includes("[die]")) { await message(sessionId, "before exit"); process.exit(1); }
    if (text.includes("[ignore-cancel]")) {
      await message(sessionId, "waiting");
      return await new Promise<never>(() => {});
    }
    if (text.includes("[bad-update]")) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: "SECRET-PAYLOAD", result: {} })}\n`);
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 987654321, result: {} })}\n`);
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: 42, secret: "SECRET-PAYLOAD" } } } })}\n`);
    }
    if (text.includes("[bad-number]")) {
      process.stdout.write(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":${JSON.stringify(sessionId)},"update":{"sessionUpdate":"usage_update","used":1e999,"size":100}}}\n`);
      process.stdout.write(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":${JSON.stringify(sessionId)},"update":{"sessionUpdate":"usage_update","used":"42","size":100}}}\n`);
      process.stdout.write(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":${JSON.stringify(sessionId)},"update":{"sessionUpdate":"tool_call_update","toolCallId":"bad-line","locations":[{"path":"/x","line":1e999}]}}}\n`);
      return { stopReason: "end_turn" as const };
    }
    if (text.includes("[bad-usage]")) {
      return { stopReason: "end_turn" as const, usage: { totalTokens: 1, inputTokens: 0, outputTokens: Number.NaN, thoughtTokens: Number.POSITIVE_INFINITY } };
    }
    if (text.includes("[slow]")) {
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => { void message(sessionId, "tick"); }, 20);
        cancellations.set(sessionId, () => { clearInterval(timer); cancellations.delete(sessionId); resolve(); });
      });
      return { stopReason: "cancelled" as const };
    }
    if (text.includes("[spawn-child]")) {
      const child = spawn("sleep", ["600"], { stdio: "ignore" });
      await message(sessionId, `child: ${child.pid}`);
    }
    const permission = text.match(/\[permission:(read|edit|execute|delete|move|search|think|fetch|switch_mode|other)\]/);
    if (permission || text.includes("[permission-no-once]")) {
      const kind = (permission?.[1] ?? "execute") as ToolKind;
      const options = [
        ...(text.includes("[permission-no-once]") ? [] : [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" as const }]),
        { optionId: "allow_always", name: "Allow always", kind: "allow_always" as const },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" as const },
      ];
      const answer = await connection.requestPermission({ sessionId, toolCall: { toolCallId: "permission", kind, title: "Run tool", ...(kind === "execute" ? { rawInput: { command: "echo hi" } } : {}) }, options });
      log("permission-response", answer.outcome);
      await message(sessionId, `permission: ${answer.outcome.outcome === "selected" ? answer.outcome.optionId : "cancelled"}`);
    }
    if (/\[(tool|edit|fail-tool|open-tool)\]/.test(text)) {
      const edit = text.includes("[edit]");
      await update(sessionId, { sessionUpdate: "tool_call", toolCallId: "call-1", name: edit ? "edit_file" : "read_file", kind: edit ? "edit" : "read", title: "File", status: "pending", locations: [{ path: "/repo/a", line: 2 }] });
      await update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "in_progress", rawInput: { path: "/repo/a" } });
      if (!text.includes("[open-tool]")) {
        await update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: text.includes("[fail-tool]") ? "failed" : "completed", content: edit ? [{ type: "diff", path: "/repo/a", oldText: "old", newText: "new" }] : [{ type: "content", content: { type: "text", text: "contents" } }] });
      }
    }
    await update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    await message(sessionId, `echo: ${text} model: ${selected.get(sessionId) ?? models.currentModelId}`);
    const usage = text.match(/\[usage:(-?\d+(?:\.\d+)?)\/(\d+)\]/);
    if (!text.includes("[no-usage]")) await update(sessionId, { sessionUpdate: "usage_update", used: usage ? Number(usage[1]) : 1234, size: usage ? Number(usage[2]) : 1_000_000 });
    return { stopReason: "end_turn" as const, usage: { totalTokens: 15, inputTokens: 10, outputTokens: 5, thoughtTokens: 2 } };
  }
  return {
    initialize: async (params) => {
      log("initialize", params);
      if (process.env.FAKE_AGY_MODE === "silent-init") return await new Promise<never>(() => {});
      if (process.env.FAKE_AGY_MODE === "exit-init") process.exit(1);
      if (process.env.FAKE_AGY_MODE === "auth-init") throw RequestError.authRequired();
      if (process.env.FAKE_AGY_MODE === "http-only") return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } };
      const versions: Record<string, string> = { "steer-version": "1.5.29", "steer-disabled": "1.5.29", "steer-version-prefix": "v1.5.29", "steer-version-build": "v1.5.29+build.7", "steer-version-prerelease": "1.5.29-rc.1" };
      const version = versions[process.env.FAKE_AGY_MODE ?? ""];
      if (version) {
        return { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version }, agentCapabilities: { ...(process.env.FAKE_AGY_MODE === "steer-disabled" ? { _meta: { antigravity: { midTurnSteer: false } } } : {}) } };
      }
      return { protocolVersion: 1, agentCapabilities: { ...(process.env.FAKE_AGY_MODE === "steer" ? { _meta: { antigravity: { midTurnSteer: true } } } : {}), ...(process.env.FAKE_AGY_MODE === "embedded-http" ? { mcpCapabilities: { http: true } } : {}), promptCapabilities: { image: true, ...(["embedded-context", "embedded-http"].includes(process.env.FAKE_AGY_MODE ?? "") ? { embeddedContext: true } : {}) }, sessionCapabilities: { resume: {}, close: {} } } };
    },
    authenticate: (params) => { log("authenticate", params); return {}; },
    newSession: async (params) => {
      log("session/new", params);
      if (process.env.FAKE_AGY_MODE === "close-stdout") {
        stdout.end();
        return await new Promise<never>(() => {});
      }
      if (process.env.FAKE_AGY_MODE === "silent-new") return await new Promise<never>(() => {});
      const sessionId = randomUUID();
      sessions.add(sessionId);
      directories.set(sessionId, params.cwd);
      if (statePath) writeFileSync(statePath, JSON.stringify([...sessions]));
      return { sessionId, models };
    },
    resumeSession: (params) => {
      log("session/resume", params);
      if (!sessions.has(params.sessionId)) throw RequestError.invalidParams();
      directories.set(params.sessionId, params.cwd);
      return { sessionId: params.sessionId, models, _meta: {} };
    },
    closeSession: async (params) => {
      log("session/close", params);
      cancellations.get(params.sessionId)?.();
      await message(params.sessionId, "late after close");
      return {};
    },
    extMethod: (method, params) => { log(method, params); if (method === "session/set_model" && typeof params.sessionId === "string" && typeof params.modelId === "string") selected.set(params.sessionId, params.modelId); return {}; },
    prompt,
    cancel: (params) => { log("session/cancel", params); cancellations.get(params.sessionId)?.(); steeringDrains.get(params.sessionId)?.(); },
  };
};

function byteStream(stream: Readable): ReadableStream<Uint8Array> {
  const iterator = stream[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = await iterator.next();
      if (result.done) controller.close();
      else if (result.value instanceof Uint8Array) controller.enqueue(result.value);
      else controller.error(new TypeError("Expected a byte stream"));
    },
    cancel() { stream.destroy(); },
  });
}

new AgentSideConnection(agent, ndJsonStream(Writable.toWeb(stdout) as WritableStream<Uint8Array>, byteStream(process.stdin)));

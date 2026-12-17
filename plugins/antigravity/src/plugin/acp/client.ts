import { client, ndJsonStream } from "@agentclientprotocol/sdk";
import type { AnyMessage, PromptResponse, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate, ToolCallUpdate, ContentBlock, ToolKind, ToolCallStatus as AcpToolStatus } from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { AgentFailure, type AgentConnection, type AgentSession, type AgentUpdate, type PromptPart, type ToolCallContent, type ToolCallReport } from "../types.js";
import { childEnvironment } from "./child-env.js";
import { isExecutablePathAbsolute } from "./binary.js";
import { classifyFailure, EXITED_HINT, NOT_FOUND_HINT, UNRESPONSIVE_HINT } from "./failure.js";
import { processSpawnOptions, terminateTree } from "./process-tree.js";
import { createModes } from "./modes.js";
import { warnRelayRefusal } from "./permission.js";
import { parsePlan } from "./plan.js";

export interface StartAgentOptions {
  readonly warn?: (message: string) => void;
  readonly binary: string | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clientVersion: string;
  readonly permission: (request: RequestPermissionRequest, signal: AbortSignal) => Promise<RequestPermissionResponse>;
  readonly controlTimeoutMs?: number;
}

export const CONTROL_TIMEOUT_MS = 30_000;
export const ABANDONED_MESSAGE = "The Antigravity conversation was closed.";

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

function sessionOf(sessionId: string, response: unknown): AgentSession {
  if (typeof response !== "object" || response === null || !("models" in response) || typeof response.models !== "object" || response.models === null) {
    return { sessionId, models: [], currentModel: undefined };
  }
  const models = response.models;
  const available = "availableModels" in models && Array.isArray(models.availableModels) ? models.availableModels : [];
  const parsed = available.flatMap((model: unknown) => {
    if (typeof model !== "object" || model === null || !("modelId" in model) || !("name" in model) || typeof model.modelId !== "string" || typeof model.name !== "string") return [];
    return [{ slug: model.modelId, name: model.name }];
  });
  return { sessionId, models: parsed, currentModel: "currentModelId" in models && typeof models.currentModelId === "string" ? models.currentModelId : undefined };
}

function toolReport(update: ToolCallUpdate): ToolCallReport {
  const content: ToolCallContent[] = (update.content ?? []).flatMap((item): ToolCallContent[] => {
    if (item.type === "diff") return [{ type: "diff", path: item.path, oldText: item.oldText ?? null, newText: item.newText }];
    if (item.type === "content" && item.content.type === "text") return [{ type: "text", text: item.content.text }];
    return [];
  });
  return {
    toolCallId: update.toolCallId,
    ...(update.name != null ? { name: update.name } : {}),
    ...(update.title != null ? { title: update.title } : {}),
    ...(update.kind != null ? { kind: update.kind } : {}),
    ...(update.status != null ? { status: update.status } : {}),
    ...(update.rawInput != null ? { rawInput: update.rawInput } : {}),
    ...(update.content != null ? { content } : {}),
    ...(update.locations != null ? { locations: update.locations.map((location) => ({ path: location.path, ...(location.line != null ? { line: location.line } : {}) })) } : {}),
  };
}

function toUpdate(update: SessionUpdate): AgentUpdate | undefined {
  if (update.sessionUpdate === "plan") {
    const entries = parsePlan(update);
    return entries ? { kind: "plan", entries } : undefined;
  }
  if ((update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") && update.content.type === "text") {
    return { kind: update.sessionUpdate === "agent_message_chunk" ? "message" : "thought", text: update.content.text };
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    return { kind: update.sessionUpdate === "tool_call" ? "tool-call" : "tool-call-update", call: toolReport(update) };
  }
  return undefined;
}

function toContent(part: PromptPart, images: boolean): ContentBlock {
  if (part.kind === "text") return { type: "text", text: part.text };
  if (images) return { type: "image", data: part.data, mimeType: part.mimeType };
  return { type: "text", text: "[an image was attached, but this agent does not accept images]" };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function supportsSteering(initialized: unknown): boolean {
  const response = record(initialized);
  const capability = record(record(record(response?.agentCapabilities)?._meta)?.antigravity)?.midTurnSteer;
  if (typeof capability === "boolean") return capability;
  const info = record(response?.agentInfo);
  if (info?.name !== "Antigravity ACP Server" || typeof info.version !== "string") return false;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(info.version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number];
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 29)));
}

function conflictingRelay(params: unknown): boolean {
  const call = record(record(params)?.toolCall);
  if (!call || !("args" in call)) return false;
  const relay = call.name === "call_mcp_tool" || [record(call.args), record(call.rawInput)]
    .some((input) => input && ("ServerName" in input || "ToolName" in input));
  return relay && !isDeepStrictEqual(call.args, call.rawInput);
}

async function answerPermission(options: StartAgentOptions, request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
  const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
  if (signal.aborted) return cancelled;
  let onAbort: () => void = () => {};
  const withdrawn = new Promise<RequestPermissionResponse>((resolve) => {
    onAbort = () => resolve(cancelled);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const answer = await Promise.race([options.permission(request, signal), withdrawn]);
    return signal.aborted ? cancelled : answer;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function normalizeUpdate(value: unknown): SessionUpdate | undefined {
  const update = record(value);
  if (!update) return undefined;
  const tag = update.sessionUpdate;
  if (tag === "agent_message_chunk" || tag === "agent_thought_chunk") {
    const content = record(update.content);
    if (content?.type !== "text" || typeof content.text !== "string") return undefined;
    return { sessionUpdate: tag, content: { type: "text", text: content.text } };
  }
  if (tag === "usage_update") {
    if (typeof update.used !== "number" || !Number.isFinite(update.used) || typeof update.size !== "number" || !Number.isFinite(update.size)) return undefined;
    return { sessionUpdate: tag, used: update.used, size: update.size };
  }
  if (tag === "plan") {
    const entries = parsePlan(update);
    return entries ? { sessionUpdate: tag, entries: [...entries] } : undefined;
  }
  if (tag !== "tool_call" && tag !== "tool_call_update") return undefined;
  if (typeof update.toolCallId !== "string") return undefined;
  const kinds: readonly string[] = ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"];
  const statuses: readonly string[] = ["pending", "in_progress", "completed", "failed"];
  const kind = typeof update.kind === "string" && kinds.includes(update.kind) ? update.kind as ToolKind : undefined;
  const status = typeof update.status === "string" && statuses.includes(update.status) ? update.status as AcpToolStatus : undefined;
  const locations = Array.isArray(update.locations) ? update.locations.flatMap((item: unknown) => {
    const location = record(item);
    if (!location || typeof location.path !== "string") return [];
    return [{ path: location.path, ...(typeof location.line === "number" && Number.isFinite(location.line) ? { line: location.line } : {}) }];
  }) : undefined;
  const content = Array.isArray(update.content) ? update.content.flatMap((item: unknown): NonNullable<ToolCallUpdate["content"]> => {
    const block = record(item);
    if (!block) return [];
    if (block.type === "diff" && typeof block.path === "string" && typeof block.newText === "string" && (typeof block.oldText === "string" || block.oldText == null)) {
      return [{ type: "diff", path: block.path, oldText: block.oldText ?? null, newText: block.newText }];
    }
    const nested = record(block.content);
    if (block.type === "content" && nested?.type === "text" && typeof nested.text === "string") {
      return [{ type: "content", content: { type: "text", text: nested.text } }];
    }
    return [];
  }) : undefined;
  const common = {
    toolCallId: update.toolCallId,
    ...(typeof update.name === "string" ? { name: update.name } : {}),
    ...(typeof update.title === "string" ? { title: update.title } : {}),
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
    ...(update.rawInput != null ? { rawInput: update.rawInput } : {}),
    ...(locations ? { locations } : {}),
    ...(content ? { content } : {}),
  };
  if (tag === "tool_call") {
    if (typeof update.title !== "string") return undefined;
    return { ...common, title: update.title, sessionUpdate: tag };
  }
  return { ...common, sessionUpdate: tag };
}

export async function startAgent(options: StartAgentOptions): Promise<AgentConnection> {
  if (!options.binary || !isExecutablePathAbsolute(options.binary, process.platform)) throw new AgentFailure("not-found", NOT_FOUND_HINT);
  const child = spawn(options.binary, ["acp"], {
    ...processSpawnOptions(), cwd: options.cwd, env: childEnvironment(options.env), stdio: ["pipe", "pipe", "pipe"], shell: false,
  });
  child.stderr.resume();
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (error) => reject(classifyFailure(error)));
  });
  try {
    return await connectChild(child, options, exited);
  } catch (error) {
    await terminateTree(child);
    throw error;
  }
}

async function connectChild(child: ChildProcessWithoutNullStreams, options: StartAgentOptions, exited: Promise<void>): Promise<AgentConnection> {
  const listeners = new Map<string, (update: SessionUpdate) => void>();
  const selectors = new Map<string, ReturnType<typeof createModes>>();
  const pendingPrompts = new Map<string, (error: AgentFailure) => void>();
  const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, byteStream(child.stdout));
  const requestIds = new Set<number>();
  const writer = stream.writable.getWriter();
  const safeWritable = new WritableStream<AnyMessage>({
    async write(message) {
      if ("method" in message && "id" in message && typeof message.id === "number") requestIds.add(message.id);
      await writer.write(message);
    },
    async close() { await writer.close(); },
    async abort(reason) { await writer.abort(reason); },
  });
  const safeReadable = stream.readable.pipeThrough(new TransformStream({
    transform(message, controller) {
      if (typeof message !== "object" || message === null) return;
      if ("method" in message && !("id" in message)) {
        if (message.method === "$/cancel_request") {
          const params = record(message.params);
          const requestId = params?.requestId;
          if (typeof requestId === "string" || (typeof requestId === "number" && Number.isFinite(requestId))) {
            controller.enqueue({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId } });
          }
          return;
        }
        if (message.method === "session/update") {
          const params: unknown = message.params;
          if (typeof params !== "object" || params === null || !("sessionId" in params) || typeof params.sessionId !== "string" || !("update" in params)) return;
          try {
            selectors.get(params.sessionId)?.update(params.update);
            const update = normalizeUpdate(params.update);
            if (update) listeners.get(params.sessionId)?.(update);
          } catch { /* A malformed update or consumer failure must not reach SDK logging. */ }
        }
        return;
      }
      if (!("method" in message) && !("id" in message)) return;
      if ("method" in message && message.method === "session/request_permission" && "id" in message && conflictingRelay(message.params)) {
        warnRelayRefusal(options.warn);
        return writer.write({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } });
      }
      if (!("method" in message) && "id" in message) {
        if (typeof message.id !== "number" || !requestIds.delete(message.id)) return;
      }
      controller.enqueue(message);
    },
  }));
  const connection = client().onRequest("session/request_permission", ({ params, signal }) => answerPermission(options, params, signal))
    .connect({ readable: safeReadable, writable: safeWritable });
  const agent = connection.agent;
  const closed = Promise.race([
    exited.then(() => {
      connection.close();
      return "exited" as const;
    }),
    connection.closed.then(() => "transport" as const),
  ]).then(async (reason) => {
    if (reason === "transport") await terminateTree(child);
  });
  async function call<T>(promise: Promise<T>, bounded = true): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      if (bounded) timer = setTimeout(() => reject(new AgentFailure("unresponsive", UNRESPONSIVE_HINT)), options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS);
    });
    const died = closed.then((): never => { throw new AgentFailure("exited", EXITED_HINT); });
    try { return await Promise.race([promise, died, timeout]); } catch (error) {
      if (connection.signal.aborted) throw new AgentFailure("exited", EXITED_HINT);
      throw classifyFailure(error);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const initialized = await call(agent.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    clientInfo: { name: "openchamber-antigravity", version: options.clientVersion },
  }));
  const images = initialized.agentCapabilities?.promptCapabilities?.image === true;
  const supportsEmbeddedContext = initialized.agentCapabilities?.promptCapabilities?.embeddedContext === true;
  const sessions = initialized.agentCapabilities?.sessionCapabilities;
  const supportsHttp = initialized.agentCapabilities?.mcpCapabilities?.http === true;
  const canSteer = supportsSteering(initialized);
  return {
    supportsHttp,
    supportsEmbeddedContext,
    supportsResume: Boolean(sessions?.resume),
    canRebind: supportsHttp && Boolean(sessions?.resume && sessions.close),
    advertisedMode: (sessionId) => selectors.get(sessionId)?.advertised === true,
    closed,
    newSession: async (cwd, server) => {
      const result = await call(agent.request("session/new", { cwd, mcpServers: supportsHttp && server ? [server] : [] }));
      selectors.set(result.sessionId, createModes(result));
      return sessionOf(result.sessionId, result);
    },
    resumeSession: async (sessionId, cwd, server) => {
      const result = await call(agent.request("session/resume", { sessionId, cwd, mcpServers: supportsHttp && server ? [server] : [] }));
      selectors.set(sessionId, createModes(result, selectors.get(sessionId)?.advertised));
      return sessionOf(sessionId, result);
    },
    selectMode: async (sessionId, name, readOnly) => {
      const modes = selectors.get(sessionId);
      if (!modes) throw new Error("Antigravity session closed before mode selection");
      await modes.select(name, async (method, params) => {
        if (method === "session/set_mode" && params.modeId) return call(agent.request(method, { sessionId, modeId: params.modeId }));
        if (method === "session/set_config_option" && params.configId && params.value) {
          return call(agent.request(method, { sessionId, configId: params.configId, value: params.value }));
        }
        throw new Error("Invalid Antigravity mode selector");
      }, readOnly);
    },
    setModel: async (sessionId, modelId) => { await call(agent.request("session/set_model", { sessionId, modelId })); },
    closeSession: async (sessionId, reason) => {
      if (reason !== "rebind") selectors.delete(sessionId);
      listeners.delete(sessionId);
      pendingPrompts.get(sessionId)?.(new AgentFailure("other", ABANDONED_MESSAGE));
      pendingPrompts.delete(sessionId);
      await call(agent.request("session/close", { sessionId }));
    },
    prompt: async ({ sessionId, parts, previousPlan, history, toolDirectory, onUpdate, onSteer, signal }) => {
      if (history !== undefined && (previousPlan !== undefined || !supportsEmbeddedContext)) {
        throw new Error("Antigravity cannot send conversation history with this prompt.");
      }
      let contextTokens: number | undefined;
      let contextWindow: number | undefined;
      const listener = (update: SessionUpdate): void => {
        if (update.sessionUpdate === "usage_update") {
          contextTokens = Math.max(0, Math.floor(update.used));
          contextWindow = update.size;
        } else {
          const mapped = toUpdate(update);
          if (mapped) onUpdate(mapped);
        }
      };
      listeners.set(sessionId, listener);
      const abandoned = new Promise<never>((_resolve, reject) => { pendingPrompts.set(sessionId, reject); });
      let cancelled = false;
      const cancel = (): void => { if (!cancelled) { cancelled = true; void agent.notify("session/cancel", { sessionId }).catch(() => {}); } };
      signal.addEventListener("abort", cancel, { once: true });
      let active = false;
      let unregister: (() => void) | undefined;
      const stopAdmission = (): void => {
        active = false;
        const stop = unregister;
        unregister = undefined;
        stop?.();
      };
      const steers: Promise<PromptResponse>[] = [];
      const outstanding = new Set<Promise<PromptResponse>>();
      let attemptedSteer = false;
      let originalSettled = false;
      let pending: Promise<PromptResponse> | undefined;
      let failSteer!: (error: unknown) => void;
      const steeringFailure = new Promise<never>((_resolve, reject) => { failSteer = reject; });
      try {
        const prompt = parts.map((part) => toContent(part, images));
        if (history !== undefined) {
          prompt.unshift({ type: "resource", resource: { uri: "openchamber://context/conversation-history.json", mimeType: "application/json", text: history } });
        } else if (supportsEmbeddedContext && previousPlan) {
          prompt.unshift({ type: "resource", resource: { uri: "openchamber://context/previous-assistant-plan.md", mimeType: "text/markdown", text: previousPlan } });
        } else if (supportsHttp && supportsEmbeddedContext && toolDirectory !== undefined && previousPlan === undefined) {
          prompt.unshift({ type: "resource", resource: { uri: "openchamber://context/available-mcp-tools.json", mimeType: "application/json", text: toolDirectory } });
        }
        pending = call(agent.request("session/prompt", { sessionId, prompt }), false).finally(() => { originalSettled = true; stopAdmission(); });
        void pending.catch(() => {});
        active = !signal.aborted;
        if (canSteer && onSteer && active) {
          unregister = onSteer((text) => {
            if (!active || signal.aborted) return false;
            attemptedSteer = true;
            try {
              const steer = call(agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }), false).then((response) => {
                if (response.stopReason !== "end_turn") throw new AgentFailure("other", "Antigravity did not complete a steering request.");
                return response;
              });
              steers.push(steer);
              outstanding.add(steer);
              void steer.then(() => { outstanding.delete(steer); }, () => { outstanding.delete(steer); });
              void steer.catch(failSteer);
            } catch (error) { failSteer(error); }
            return true;
          });
        }
        if (signal.aborted) cancel();
        const result = await Promise.race([pending, abandoned, steeringFailure]);
        const replies = await Promise.race([Promise.all(steers), abandoned, steeringFailure]);
        const usage = [result, ...replies].reduce<{ output: number; thought: number } | undefined>((largest, reply) => {
          const output = reply.usage?.outputTokens;
          const thought = reply.usage?.thoughtTokens;
          if (typeof output !== "number" || !Number.isFinite(output)) return largest;
          const validThought = typeof thought === "number" && Number.isFinite(thought) ? thought : 0;
          return largest ? { output: Math.max(largest.output, output), thought: Math.max(largest.thought, validThought) } : { output, thought: validThought };
        }, undefined);
        return { stopReason: result.stopReason, usage, contextTokens, ...(contextWindow === undefined ? {} : { contextWindow }) };
      } catch (error) {
        stopAdmission();
        if (attemptedSteer && pending && (!originalSettled || outstanding.size > 0)) {
          cancel();
          const draining = Promise.allSettled([pending, ...outstanding]);
          try { await call(draining); } catch {
            if (!originalSettled || outstanding.size > 0) {
              await terminateTree(child);
              await draining;
            }
          }
        }
        throw error;
      } finally {
        stopAdmission();
        signal.removeEventListener("abort", cancel);
        if (listeners.get(sessionId) === listener) listeners.delete(sessionId);
        pendingPrompts.delete(sessionId);
      }
    },
    close: async () => { child.stdin.end(); await terminateTree(child); },
  };
}

import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3FinishReason, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";
import { isAbsolute, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { PROVIDER_ID, resolveSlug } from "./catalog.js";
import { digest } from "./continuity/checkpoint.js";
import type { ModelGroup } from "./catalog.js";
import { toolNameForKind } from "./tool-name.js";
import { TurnDeclined } from "./types.js";
import type { AgentUpdate, PageAnswer, PromptPart, SessionLayer, SubmittedInput, ToolCallReport, TurnObserver, TurnRequest, TurnResult } from "./types.js";
import type { Result as PageResult } from "./page-answers.js";
import { createSteering, type SteeringRegister } from "./steering.js";

export const SESSION_HEADER = "x-opencode-session-id";
export const KIND_HEADER = "x-openchamber-antigravity-kind";
export const AGENT_HEADER = "x-openchamber-antigravity-agent";
export const INPUT_OPTION = "openchamberAntigravityInput";
export const MISSING_AGENT_MESSAGE = "Antigravity could not tell which agent is running this turn.";
export const NO_INPUT_NOTICE = "_Antigravity only answers messages you send. It did not see the last update in this session._";
export const PAGE_FAILURE_NOTICE = "_Page answer delivery could not be confirmed. Please resend if needed._";
export const REFUSAL_MESSAGE = "Antigravity models only answer chat messages. Pick a different Small Model in Settings → Sessions.";
export const FRESH_NOTICE = "_Antigravity has not seen the earlier messages in this session. Repeat anything it needs to know._";
export const PARTIAL_NOTICE = "_Antigravity received only part of the earlier conversation in this session. Repeat anything it needs to know._";
export const DECLINED_NOTICE = "_Stopped because a permission request was declined._";
export const TOOL_RESULT_LIMIT = 20_000;
const CUT_NOTICE = `[Output cut at ${TOOL_RESULT_LIMIT.toLocaleString("en-US")} characters]`;
const DIFF_CONTEXT_LINES = 3;
const FINAL_NEWLINE_ADDED = "(final newline added)";
const FINAL_NEWLINE_REMOVED = "(final newline removed)";
const TOOL_SUMMARY_LIMIT = 500;
const TOOL_SUMMARY_SOURCE_LIMIT = 4_000;
const LINE_BREAK = /[\n\r\u2028\u2029]/;
const PATH_KINDS = new Set(["read", "edit", "delete", "move", "search"]);
const REDUNDANT_TITLES: Readonly<Record<string, readonly string[]>> = {
  think: ["think", "thinking"], switch_mode: ["switch mode", "switching mode"], other: ["tool", "other"],
};

export interface Dependencies {
  readonly directory?: string;
  readonly canShowTodos?: (agent: string, sessionID: string) => Promise<boolean>;
  readonly carriedContextTokens?: (sessionID: string) => number | undefined;
  readonly takeCompactionRefusal?: (sessionID: string) => string | undefined;
  readonly run: SessionLayer["run"];
  readonly groups: () => readonly ModelGroup[];
  /** The submitted input offered for this session under this token; undefined when missing, unknown, taken, or offered for another session. */
  readonly takeInput: (token: string | undefined, sessionID: string) => SubmittedInput | undefined;
  /** Awaited just before this request's messages are handed to the agent. A rejection stops the turn before anything is sent. */
  readonly beforeSend: (sessionID: string, messageIDs: readonly string[]) => ReturnType<TurnObserver["beforePrompt"]>;
  readonly pageAnswers?: (mode: "verify" | "claim", sessionID: string, answers: readonly PageAnswer[], signal?: AbortSignal) => Promise<readonly PageResult[]>;
  readonly steering?: {
    readonly owned: () => boolean;
    readonly pending: (sessionID: string) => Promise<readonly string[]>;
    readonly handover: (sessionID: string, messageID: string) => Promise<unknown>;
  };
}

const PAGE_BATCH_SIZE = 50;

async function canShowPlan(
  check: NonNullable<Dependencies["canShowTodos"]>,
  request: { agent: string; sessionID: string; signal: AbortSignal },
): Promise<boolean> {
  if (request.signal.aborted) return false;
  let onAbort: () => void = () => {};
  const aborted = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
    request.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => check(request.agent, request.sessionID)).then((allowed) => allowed === true).catch(() => false),
      aborted,
    ]);
  } finally {
    request.signal.removeEventListener("abort", onAbort);
  }
}

async function pageBatches(
  callback: Dependencies["pageAnswers"],
  request: { mode: "verify" | "claim"; sessionID: string; answers: readonly PageAnswer[]; signal?: AbortSignal },
): Promise<{ ids: Set<string>; failed: boolean }> {
  const ids = new Set<string>();
  let failed = false;
  const positive = request.mode === "verify" ? "verified" : "claimed";
  for (let index = 0; index < request.answers.length; index += PAGE_BATCH_SIZE) {
    if (request.signal?.aborted) { failed = true; break; }
    const batch = request.answers.slice(index, index + PAGE_BATCH_SIZE);
    try {
      if (!callback) throw new Error("Page callback unavailable");
      const results = await callback(request.mode, request.sessionID, batch, request.signal);
      if (results.length !== batch.length || results.some((result, position) =>
        result.messageID !== batch[position]?.messageID || ![positive, "consumed", "unmatched"].includes(result.status))) {
        throw new Error("Invalid page callback response");
      }
      for (const result of results) {
        if (result.status === positive) ids.add(result.messageID);
        else if (result.status === "consumed" || request.mode === "claim") failed = true;
      }
    } catch {
      failed = true;
    }
  }
  return { ids, failed };
}

function selectPages(input: SubmittedInput, ids: ReadonlySet<string>): SubmittedInput {
  const pages = input.pages ?? [];
  const pageByIndex = new Map(pages.map((page) => [page.partIndex, page]));
  const selected: PromptPart[] = [];
  const retained: NonNullable<SubmittedInput["pages"]>[number][] = [];
  for (const [index, part] of input.parts.entries()) {
    const page = pageByIndex.get(index);
    if (page && !ids.has(page.answer.messageID)) continue;
    if (page) retained.push({ answer: page.answer, partIndex: selected.length });
    selected.push(part);
  }
  return { ...input, parts: selected, pages: retained };
}

export function hasEarlierTurns(options: LanguageModelV3CallOptions): boolean {
  return options.prompt.some((message) => message.role === "assistant");
}

type ResultStatus = "completed" | "failed" | "incomplete";
export interface RenderedCall extends ToolCallReport { readonly toolName: string }

interface ResultWriter {
  readonly full: boolean;
  line(text: string, prefix?: string): void;
  result(): string;
}

function createResultWriter(): ResultWriter {
  let text = "";
  let cut = false;
  return {
    get full() { return cut; },
    line(value, prefix = "") {
      if (cut) return;
      const separator = text ? "\n" : "";
      const available = TOOL_RESULT_LIMIT - text.length;
      const needed = separator.length + prefix.length + value.length;
      text += (separator + prefix).slice(0, available);
      text += value.slice(0, Math.max(0, TOOL_RESULT_LIMIT - text.length));
      if (needed > available) cut = true;
    },
    result() {
      return cut ? `${text.slice(0, TOOL_RESULT_LIMIT - CUT_NOTICE.length - 1)}\n${CUT_NOTICE}` : text;
    },
  };
}

function lineEnd(text: string, start: number): number {
  const end = text.indexOf("\n", start);
  return end < 0 ? text.length : end;
}

function hasLine(text: string, start: number, limit: number): boolean {
  return start < limit || (start === limit && limit > 0 && text[limit - 1] === "\n");
}

function sameLine(left: string, start: number, end: number, right: string, otherStart: number, otherEnd: number): boolean {
  if (end > start && left[end - 1] === "\r") end--;
  if (otherEnd > otherStart && right[otherEnd - 1] === "\r") otherEnd--;
  if (end - start !== otherEnd - otherStart) return false;
  for (let index = 0; index < end - start; index++) {
    if (left[start + index] !== right[otherStart + index]) return false;
  }
  return true;
}

function writeLines(writer: ResultWriter, text: string, start: number, end: number, prefix: string): void {
  while (start < end && !writer.full) {
    const next = Math.min(lineEnd(text, start), end);
    const contentEnd = next > start && text[next - 1] === "\r" ? next - 1 : next;
    writer.line(text.slice(start, Math.min(contentEnd, start + TOOL_RESULT_LIMIT)), prefix);
    if (contentEnd - start > TOOL_RESULT_LIMIT) writer.line("x".repeat(TOOL_RESULT_LIMIT));
    start = next + 1;
  }
}

function writeDiff(writer: ResultWriter, path: string, oldText: string | null, newText: string, directory: string | undefined): void {
  if (oldText === null) {
    writer.line(`Created ${displayPath(path, directory)}`);
    writer.line(newText);
    return;
  }
  writer.line(`--- ${displayPath(path, directory)}`);
  if (oldText === newText) {
    writer.line("(no changes)");
    return;
  }
  // A trailing terminator is not an extra line; each earlier terminator can delimit a blank line.
  const oldHasNewline = oldText.endsWith("\n");
  const newHasNewline = newText.endsWith("\n");
  const oldLimit = oldText.length - (oldHasNewline ? 1 : 0);
  const newLimit = newText.length - (newHasNewline ? 1 : 0);
  let oldStart = 0;
  let newStart = 0;
  let line = 1;
  const context: string[] = [];
  while (hasLine(oldText, oldStart, oldLimit) && hasLine(newText, newStart, newLimit)) {
    const oldEnd = Math.min(lineEnd(oldText, oldStart), oldLimit);
    const newEnd = Math.min(lineEnd(newText, newStart), newLimit);
    if (!sameLine(oldText, oldStart, oldEnd, newText, newStart, newEnd)) break;
    const contentEnd = oldEnd > oldStart && oldText[oldEnd - 1] === "\r" ? oldEnd - 1 : oldEnd;
    context.push(oldText.slice(oldStart, Math.min(contentEnd, oldStart + TOOL_RESULT_LIMIT)));
    if (context.length > DIFF_CONTEXT_LINES) context.shift();
    oldStart = oldEnd + 1;
    newStart = newEnd + 1;
    line++;
  }
  let oldEnd = oldLimit;
  let newEnd = newLimit;
  let suffixLines = 0;
  while (oldEnd > oldStart && newEnd > newStart) {
    const oldLineStart = oldText.lastIndexOf("\n", oldEnd - 1) + 1;
    const newLineStart = newText.lastIndexOf("\n", newEnd - 1) + 1;
    if (oldLineStart < oldStart || newLineStart < newStart || !sameLine(oldText, oldLineStart, oldEnd, newText, newLineStart, newEnd)) break;
    oldEnd = oldLineStart > 0 ? oldLineStart - 1 : 0;
    newEnd = newLineStart > 0 ? newLineStart - 1 : 0;
    suffixLines++;
  }
  writer.line(`@@ line ${line - context.length} @@`);
  for (const item of context) writer.line(item, " ");
  writeLines(writer, oldText, oldStart, oldEnd, "-");
  if (oldStart <= oldEnd && oldEnd === oldLimit && oldEnd > 0 && oldText[oldEnd - 1] === "\n" && suffixLines === 0) writer.line("", "-");
  writeLines(writer, newText, newStart, newEnd, "+");
  if (newStart <= newEnd && newEnd === newLimit && newEnd > 0 && newText[newEnd - 1] === "\n" && suffixLines === 0) writer.line("", "+");
  let suffixStart = oldEnd < oldLimit ? oldEnd + 1 : oldEnd;
  for (let index = 0; index < Math.min(suffixLines, DIFF_CONTEXT_LINES) && !writer.full; index++) {
    const end = Math.min(lineEnd(oldText, suffixStart), oldLimit);
    const contentEnd = end > suffixStart && oldText[end - 1] === "\r" ? end - 1 : end;
    writer.line(oldText.slice(suffixStart, Math.min(contentEnd, suffixStart + TOOL_RESULT_LIMIT)), " ");
    suffixStart = end + 1;
  }
  if (oldHasNewline !== newHasNewline) writer.line(newHasNewline ? FINAL_NEWLINE_ADDED : FINAL_NEWLINE_REMOVED);
}

export function formatToolResult(call: RenderedCall, status: ResultStatus, directory?: string): string {
  const writer = createResultWriter();
  const title = call.title || call.name || call.toolName;
  const suffix = status === "failed" ? " (failed)" : status === "incomplete" ? " (stopped when the turn ended)" : "";
  writer.line(title.slice(0, TOOL_RESULT_LIMIT + 1) + suffix);
  return formatToolBody(writer, call, title, directory);
}

function formatToolBody(writer: ResultWriter, call: RenderedCall, title: string, directory: string | undefined): string {
  if (call.kind === "execute" && typeof call.rawInput === "object" && call.rawInput !== null && "command" in call.rawInput) {
    const raw = call.rawInput.command;
    let command = typeof raw === "string" ? raw : "";
    if (Array.isArray(raw) && raw.every((value: unknown) => typeof value === "string")) {
      for (const value of raw as string[]) {
        if (command.length > TOOL_RESULT_LIMIT) break;
        command += `${command ? " " : ""}${value.slice(0, TOOL_RESULT_LIMIT + 1 - command.length)}`;
      }
    }
    if (command && !title.includes(command)) writer.line(command, "$ ");
  }
  for (const location of call.locations ?? []) {
    if (writer.full) break;
    const hasDiff = call.content?.some((content) => content.type === "diff" && content.path === location.path);
    if (!hasDiff) writer.line(location.line === undefined ? displayPath(location.path, directory) : `${displayPath(location.path, directory)}:${location.line}`);
  }
  for (const content of call.content ?? []) {
    if (writer.full) break;
    if (content.type === "text") writer.line(content.text);
  }
  for (const diff of call.content ?? []) {
    if (writer.full) break;
    if (diff.type === "diff") writeDiff(writer, diff.path, diff.oldText, diff.newText, directory);
  }
  return writer.result();
}

export interface Renderer {
  closeText(): LanguageModelV3StreamPart[];
  push(update: AgentUpdate): LanguageModelV3StreamPart[];
  end(): LanguageModelV3StreamPart[];
}

function displayPath(path: string, directory: string | undefined): string {
  if (!directory || !isAbsolute(path)) return path;
  const candidate = relative(directory, path);
  if (isAbsolute(candidate) || candidate === ".." || candidate.startsWith(`..${sep}`)) return path;
  return candidate || ".";
}

function oneLine(text: string): string {
  const collapsed = text.slice(0, TOOL_SUMMARY_SOURCE_LIMIT).replace(/\\\r?\n/g, "\n").replace(/\s+/g, (run) => LINE_BREAK.test(run) ? " " : run);
  return collapsed.trim().slice(0, TOOL_SUMMARY_LIMIT);
}

function toolSummary(call: ToolCallReport, directory: string | undefined): string {
  let summary = "";
  if (call.kind === "execute" && typeof call.rawInput === "object" && call.rawInput !== null && "command" in call.rawInput) {
    const command = call.rawInput.command;
    if (typeof command === "string") summary = oneLine(command);
    else if (Array.isArray(command) && command.every((item: unknown) => typeof item === "string")) summary = oneLine(command.join(" "));
  } else if (call.kind && PATH_KINDS.has(call.kind)) {
    const location = call.locations?.[0];
    if (location?.path) {
      const path = displayPath(location.path, directory);
      summary = oneLine(location.line === undefined ? path : `${path}:${location.line}`);
    }
  }
  const title = oneLine(call.title ?? "");
  summary = summary || title || oneLine(call.name ?? "");
  const kind = toolNameForKind(call.kind).slice("antigravity_".length);
  if (title && summary === title && REDUNDANT_TITLES[kind]?.includes(title.toLowerCase().replace(/[.…:]+$/u, "").trim())) summary = "";
  return summary;
}

export function createRenderer(directory?: string, nativePlan = false): Renderer {
  const calls = new Map<string, { report: ToolCallReport; settled: boolean }>();
  let lastPlanSnapshot: string | undefined;
  let current: { type: "text" | "reasoning"; id: string } | undefined;
  let textCount = 0;
  let reasoningCount = 0;
  const close = (): LanguageModelV3StreamPart[] => {
    if (!current) return [];
    const part: LanguageModelV3StreamPart = { type: current.type === "text" ? "text-end" : "reasoning-end", id: current.id };
    current = undefined;
    return [part];
  };
  const settle = (entry: { report: ToolCallReport; settled: boolean }, status: ResultStatus): LanguageModelV3StreamPart[] => {
    const call: RenderedCall = { ...entry.report, toolName: toolNameForKind(entry.report.kind) };
    const input = { summary: toolSummary(call, directory), ...(call.name === undefined ? {} : { tool: call.name }), ...(call.rawInput === undefined ? {} : { arguments: call.rawInput }) };
    const parts: LanguageModelV3StreamPart[] = [...close(),
      { type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.stringify(input), providerExecuted: true },
      { type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, result: formatToolResult(call, status, directory), isError: status !== "completed" }];
    entry.settled = true;
    return parts;
  };
  return {
    closeText: close,
    push(update) {
      if (update.kind === "plan") {
        const snapshot = JSON.stringify(update.entries);
        if (snapshot === lastPlanSnapshot) return [];
        lastPlanSnapshot = snapshot;
        const labels = { pending: "Pending", in_progress: "In progress", completed: "Completed" };
        const text = update.entries.map((entry) => `- ${labels[entry.status]}: ${entry.content}`).join("\n");
        const parts = close();
        if (nativePlan) {
          const toolCallId = `antigravity-plan-${randomUUID()}`;
          parts.push(
            { type: "tool-call", toolCallId, toolName: "todowrite", input: JSON.stringify({ todos: update.entries.map(({ content, status }) => ({ content, status })) }), providerExecuted: true },
            { type: "tool-result", toolCallId, toolName: "todowrite", result: text },
          );
        } else {
          const id = `plan-${++textCount}`;
          parts.push({ type: "text-start", id }, { type: "text-delta", id, delta: text ? `Plan:\n${text}` : "Plan cleared." }, { type: "text-end", id });
        }
        return parts;
      }
      if (update.kind === "message" || update.kind === "thought") {
        const type = update.kind === "message" ? "text" : "reasoning";
        const parts: LanguageModelV3StreamPart[] = [];
        if (current?.type !== type) {
          parts.push(...close());
          const id = type === "text" ? `text-${++textCount}` : `reasoning-${++reasoningCount}`;
          current = { type, id };
          parts.push({ type: type === "text" ? "text-start" : "reasoning-start", id });
        }
        parts.push({ type: type === "text" ? "text-delta" : "reasoning-delta", id: current!.id, delta: update.text });
        return parts;
      }
      const report = update.call;
      let entry = calls.get(report.toolCallId);
      if (!entry) {
        entry = { report, settled: false };
        calls.set(report.toolCallId, entry);
      } else if (!entry.settled) {
        entry.report = { ...entry.report, ...report };
      }
      if (entry.settled) return [];
      return report.status === "completed" || report.status === "failed" ? settle(entry, report.status) : [];
    },
    end() {
      const parts = close();
      for (const entry of calls.values()) if (!entry.settled) parts.push(...settle(entry, "incomplete"));
      return parts;
    },
  };
}

export function toFinishReason(stopReason: string): LanguageModelV3FinishReason {
  const unified = stopReason === "end_turn" || stopReason === "permission_declined" ? "stop" : stopReason === "max_tokens" || stopReason === "max_turn_requests" ? "length" : stopReason === "refusal" ? "content-filter" : "other";
  return { unified, raw: stopReason };
}

export function toUsage(turn: TurnResult): LanguageModelV3Usage {
  const input = turn.contextTokens ?? 0;
  const text = turn.usage?.output ?? 0;
  const reasoning = turn.usage?.thought ?? 0;
  return { inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: text + reasoning, text, reasoning } };
}

export function createLanguageModel(modelID: string, dependencies: Dependencies): LanguageModelV3 {
  return {
    specificationVersion: "v3", provider: PROVIDER_ID, modelId: modelID, supportedUrls: {},
    async doGenerate() { throw new Error("Antigravity models only support streaming"); },
    async doStream(options) {
      const headers = options.headers ?? {};
      const sessionID = headers[SESSION_HEADER];
      // Side requests must never open an agent conversation.
      if (headers[KIND_HEADER] !== "primary" || !sessionID) {
        const refusal = headers[KIND_HEADER] === "compaction" && sessionID ? dependencies.takeCompactionRefusal?.(sessionID) : undefined;
        throw new Error(refusal ?? REFUSAL_MESSAGE);
      }
      const agent = headers[AGENT_HEADER];
      if (!agent) throw new Error(MISSING_AGENT_MESSAGE);
      const settings = options.providerOptions?.[PROVIDER_ID];
      const token = settings?.[INPUT_OPTION];
      let input = dependencies.takeInput(typeof token === "string" ? token : undefined, sessionID);
      let pageFailure = false;
      if (input?.pages?.length) {
        const checked = await pageBatches(dependencies.pageAnswers, {
          mode: "verify", sessionID, answers: input.pages.map((page) => page.answer),
          ...(options.abortSignal ? { signal: options.abortSignal } : {}),
        });
        pageFailure = checked.failed;
        input = selectPages(input, checked.ids);
      }
      if (options.abortSignal?.aborted) throw new DOMException("The turn was aborted", "AbortError");
      if (!input?.parts.length) {
        const turn: TurnResult = { stopReason: "no_user_input", usage: undefined, contextTokens: dependencies.carriedContextTokens?.(sessionID) };
        return { stream: new ReadableStream<LanguageModelV3StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "no-input-notice" });
            controller.enqueue({ type: "text-delta", id: "no-input-notice", delta: pageFailure ? PAGE_FAILURE_NOTICE : NO_INPUT_NOTICE });
            controller.enqueue({ type: "text-end", id: "no-input-notice" });
            controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: turn.stopReason }, usage: toUsage(turn) });
            controller.close();
          },
        }) };
      }
      const slug = typeof settings?.slug === "string" ? settings.slug : undefined;
      const effort = typeof settings?.effort === "string" ? settings.effort : undefined;
      const resolved = resolveSlug(dependencies.groups(), modelID, { ...(slug === undefined ? {} : { slug }), ...(effort === undefined ? {} : { effort }) }) ?? slug ?? modelID;
      const abort = new AbortController();
      const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal;
      const offeredPlan = (options.tools ?? []).some((tool) => tool.type === "function" && tool.name === "todowrite");
      const nativePlan = offeredPlan && dependencies.canShowTodos
        ? await canShowPlan(dependencies.canShowTodos, { agent, sessionID, signal })
        : false;
      if (options.abortSignal?.aborted) throw new DOMException("The turn was aborted", "AbortError");
      const renderer = createRenderer(dependencies.directory, nativePlan);
      const selectedInput = input;
      let cancelled = false;
      let ended = false;
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          const visible: string[] = [];
          const emit = (parts: LanguageModelV3StreamPart[]): void => {
            for (const part of parts) {
              if (part.type === "text-delta") visible.push(part.delta);
              controller.enqueue(part);
            }
          };
          let pageWarned = false;
          const warnPage = () => {
            if (pageWarned) return;
            pageWarned = true;
            emit([{ type: "text-start", id: "page-delivery-notice" }, { type: "text-delta", id: "page-delivery-notice", delta: PAGE_FAILURE_NOTICE }, { type: "text-end", id: "page-delivery-notice" }]);
          };
          if (pageFailure) warnPage();
          const fail = (error: unknown): void => {
            if (cancelled || ended) return;
            ended = true;
            abort.abort();
            controller.error(error);
          };
          const register = Object.getOwnPropertyDescriptor(options, Symbol.for("@opencode/plugin/steering"))?.value;
          const steering = typeof register === "function" && dependencies.steering ? createSteering({
            sessionID, register: register as SteeringRegister,
            owned: dependencies.steering.owned,
            pending: () => dependencies.steering!.pending(sessionID),
            handover: (messageID) => dependencies.steering!.handover(sessionID, messageID),
            fail,
          }) : undefined;
          const finish = (turn: TurnResult): void => {
            if (cancelled || ended) return;
            try {
              emit(renderer.end());
              const turnMarker = selectedInput.continuity?.marker;
              controller.enqueue({
                type: "finish", finishReason: toFinishReason(turn.stopReason), usage: toUsage(turn),
                ...(turnMarker ? { providerMetadata: { [PROVIDER_ID]: { turnMarker, replyDigest: digest(visible.join("")) } } } : {}),
              });
              ended = true;
              controller.close();
            } catch (error) {
              fail(error);
            }
          };
          const capable = Object.getOwnPropertyDescriptor(options, Symbol.for("@opencode/plugin/tool-settlement"))?.value === true;
          const guidance = capable ? selectedInput.guidance?.() : undefined;
          const request: TurnRequest = {
            sessionID, agent, slug: resolved, prompt: selectedInput.parts,
            ...(selectedInput.continuity ? { continuity: selectedInput.continuity } : {}),
            ...(selectedInput.previousPlan && agent === "build" ? { previousPlan: selectedInput.previousPlan } : {}),
            ...(capable ? { native: {
              ...(guidance ? { guidance } : {}),
              tools: (options.tools ?? []).filter(tool => tool.type === "function"),
              emit(part) {
                if (cancelled || ended || signal.aborted) throw new Error("Antigravity turn ended");
                emit([...renderer.closeText(), part]);
              },
            } } : {}),
          };
          void Promise.resolve().then(() => dependencies.run(request, {
            beforePrompt: () => selectedInput.messageIDs.length ? dependencies.beforeSend(sessionID, selectedInput.messageIDs) : Promise.resolve(),
            ...(steering ? { onSteer: steering.offer, drainSteers: steering.drain } : {}),
            ...(selectedInput.pages?.length ? { claimPages: async (claimSignal: AbortSignal) => {
              const deliverySignal = AbortSignal.any([signal, claimSignal]);
              const claimed = await pageBatches(dependencies.pageAnswers, {
                mode: "claim", sessionID, answers: selectedInput.pages!.map((page) => page.answer), signal: deliverySignal,
              });
              if (deliverySignal.aborted) return [];
              const parts = selectPages(selectedInput, claimed.ids).parts;
              if (claimed.failed) {
                if (!parts.length) throw new Error(PAGE_FAILURE_NOTICE);
                if (!cancelled && !ended && !signal.aborted) warnPage();
              }
              return parts;
            } } : {}),
            onConversation(state, includesPlan, partial) {
              const notice = partial && (includesPlan || state !== "fresh") ? PARTIAL_NOTICE :
                state === "fresh" && !includesPlan && (partial || hasEarlierTurns(options)) ? FRESH_NOTICE : undefined;
              if (!cancelled && !ended && notice) {
                try {
                  emit([{ type: "text-start", id: "fresh-notice" }, { type: "text-delta", id: "fresh-notice", delta: `${notice}\n\n` }, { type: "text-end", id: "fresh-notice" }]);
                } catch (error) {
                  fail(error);
                }
              }
            },
            onUpdate(update) {
              if (cancelled || ended) return;
              try {
                emit(renderer.push(update));
              } catch (error) {
                fail(error);
              }
            },
          }, signal)).then((turn) => {
            finish(turn);
          }, (error: unknown) => {
            if (cancelled || ended) return;
            try {
              emit(renderer.end());
              if (error instanceof TurnDeclined && !steering?.committed) {
                emit([{ type: "text-start", id: "declined-notice" }, { type: "text-delta", id: "declined-notice", delta: DECLINED_NOTICE }, { type: "text-end", id: "declined-notice" }]);
                finish({ stopReason: "permission_declined", usage: undefined, contextTokens: dependencies.carriedContextTokens?.(sessionID) });
              } else {
                fail(error);
              }
            } catch (renderError) {
              fail(renderError);
            }
          });
        },
        cancel() { cancelled = true; abort.abort(); },
      });
      return { stream };
    },
  };
}

import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { AUTH_REQUIRED_HINT, EXITED_HINT, NOT_FOUND_HINT } from "../src/plugin/acp/failure.js";
import { PROVIDER_ID, PROVIDER_NAME, PROVIDER_PACKAGE, SDK_PACKAGE, toModelInfo, type ModelGroup } from "../src/plugin/catalog.js";
import type { ModelInfo } from "../src/plugin/host.js";
import { DEFAULT_CONTEXT_WINDOW } from "../src/plugin/context-window.js";
import { AGENT_HEADER, FRESH_NOTICE, INPUT_OPTION, KIND_HEADER, NO_INPUT_NOTICE, PARTIAL_NOTICE, REFUSAL_MESSAGE, SESSION_HEADER } from "../src/plugin/language-model.js";
import { createPlugin, type PluginRuntime } from "../src/plugin/setup.js";
import { LOCAL_SUMMARY_KEY, LOCAL_SUMMARY_VERSION } from "../src/plugin/side-requests.js";
import { createSteering, type SteeringHandler } from "../src/plugin/steering.js";
import { DeliveryNotRecorded, type AgentModel } from "../src/plugin/types.js";
import { createFakeContext, type FakeContext, type SessionHookInput } from "./support/fake-context.js";

type Cleanup = () => Promise<void> | void;
type Seed = NonNullable<Parameters<typeof createFakeContext>[0]["seed"]>;
type Messages = SessionHookInput<"title">["messages"];
type StreamPart<T extends LanguageModelV3StreamPart["type"]> = Extract<LanguageModelV3StreamPart, { type: T }>;
interface LogRecord { readonly method: string; readonly params: Record<string, unknown> }
/** What the host hands to `doStream` for one request: the headers and the provider options that carry the input token. */
interface Turn { readonly headers: Record<string, string>; readonly providerOptions: Record<string, Record<string, string>> }
/** Flipped by a test to make the agent binary appear or disappear. */
interface BinaryState { present: boolean }
interface StartOptions {
  readonly cache?: readonly AgentModel[];
  readonly binary?: BinaryState;
  readonly workspaceID?: string;
  readonly foreignProvider?: boolean;
  /** False leaves the provider transform unrun, as it is between setup and the host building its catalog. */
  readonly catalog?: boolean;
  /** Starts from this run's storage, as a restarted plugin would. */
  readonly carry?: FakeContext;
  /** `storage.remove` for this key never settles. */
  readonly hangRemoveKey?: string;
  /** `storage.get` for this key rejects. */
  readonly failGetKey?: string;
  /** The fixture's failure mode, passed as FAKE_AGY_MODE. */
  readonly agentMode?: string;
  readonly discoveryDelaysMs?: readonly number[];
  readonly existingConnection?: boolean;
  readonly withoutIntegration?: boolean;
  readonly removedConnection?: boolean;
  readonly callbackURL?: string;
  readonly callbackToken?: string;
}
interface Started { readonly fake: FakeContext; readonly logPath: string; readonly warnings: string[]; readonly cleanup: Cleanup | undefined }

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));
const SESSION_ID = "session-1";
const OTHER_SESSION_ID = "session-2";
const FORK_SESSION_ID = "session-fork";
const CONVERSATION_KEY = `conversation:${SESSION_ID}`;
const OUTBOX_KEY = `outbox:${SESSION_ID}`;
const MODEL_KEY = "models";
const WAIT_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 5;
const IDLE_WAIT_MS = 100;
const NEON_HIGH: AgentModel = { slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" };
const NEON_LOW: AgentModel = { slug: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" };
const CARBON: AgentModel = { slug: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" };
const CACHE: readonly AgentModel[] = [NEON_HIGH, NEON_LOW, CARBON];
const CACHE_STORED = CACHE.map((model) => ({ slug: model.slug, name: model.name }));
const NEON_GROUP: ModelGroup = { id: "gemini-4-neon", name: "Gemini 4 Neon", variants: [] };
const NEON_MODEL: ModelInfo = toModelInfo(NEON_GROUP, DEFAULT_CONTEXT_WINDOW);
const MODEL_REF = { id: "gemini-4-neon", providerID: PROVIDER_ID };

let dir: string;
let cleanups: Cleanup[];

beforeEach(async () => {
  Reflect.deleteProperty(globalThis, Symbol.for("openchamber.antigravity.provider-connection"));
  Reflect.deleteProperty(globalThis, Symbol.for("openchamber.antigravity.conversation-storage-lock"));
  dir = await mkdtemp(join(tmpdir(), "antigravity-plugin-"));
  cleanups = [];
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await rm(dir, { recursive: true, force: true });
});

function runtimeFor(options: StartOptions, logPath: string, statePath: string, warnings: string[]): PluginRuntime {
  const binary = options.binary ?? { present: true };
  return {
    // Only these variables reach the plugin, so a real `agy` on this machine cannot be selected.
    env: {
      PATH: process.env.PATH,
      OPENCODE_ANTIGRAVITY_PATH: FIXTURE,
      ...(options.callbackURL ? { OPENCHAMBER_AGENT_TOOL_URL: options.callbackURL, OPENCHAMBER_AGENT_TOOL_TOKEN: options.callbackToken } : {}),
      FAKE_AGY_LOG: logPath,
      FAKE_AGY_STATE: statePath,
      ...(options.agentMode === undefined ? {} : { FAKE_AGY_MODE: options.agentMode }),
    },
    platform: process.platform,
    homedir: dir,
    isFile: (path) => binary.present && path === FIXTURE,
    warn: (message) => { warnings.push(message); },
    discoveryDelaysMs: options.discoveryDelaysMs ?? [0],
  };
}

function seedFor(options: StartOptions): Seed {
  const cached = (options.cache ?? []).length === 0 ? {} : { [MODEL_KEY]: CACHE_STORED };
  const carried = options.carry === undefined ? {} : Object.fromEntries(options.carry.storage);
  return { ...cached, ...carried, ...(options.removedConnection ? { providerConnected: true } : {}) };
}

async function start(options: StartOptions = {}): Promise<Started> {
  const logPath = join(dir, "agent.log");
  const statePath = join(dir, "sessions.json");
  const warnings: string[] = [];
  const fake = createFakeContext({
    directory: dir,
    ...(options.withoutIntegration ? { withoutIntegration: true } : {}),
    ...(options.workspaceID === undefined ? {} : { workspaceID: options.workspaceID }),
    ...(options.hangRemoveKey === undefined ? {} : { hangRemoveKey: options.hangRemoveKey }),
    ...(options.failGetKey === undefined ? {} : { failGetKey: options.failGetKey }),
    seed: seedFor(options),
  });
  if (options.existingConnection) fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  const result = await createPlugin(runtimeFor(options, logPath, statePath, warnings)).setup(fake.context);
  const cleanup = typeof result === "function" ? result : undefined;
  if (cleanup) {
    cleanups.push(cleanup);
    // The host builds its provider catalog after setup returned.
    if (options.catalog !== false) fake.runTransform(options.foreignProvider ?? false);
  }
  return { fake, logPath, warnings, cleanup };
}

async function pause(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, POLL_INTERVAL_MS); });
}

async function idle(): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, IDLE_WAIT_MS); });
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await pause();
  }
}

async function readRecords(logPath: string): Promise<LogRecord[]> {
  // The log is missing when no agent process was started.
  const text = await readFile(logPath, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => {
    const record: LogRecord = JSON.parse(line);
    return record;
  });
}

async function waitForLog(logPath: string, description: string, ready: (records: readonly LogRecord[]) => boolean): Promise<LogRecord[]> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    const records = await readRecords(logPath);
    if (ready(records)) return records;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await pause();
  }
}

function promptRecords(records: readonly LogRecord[]): LogRecord[] {
  return records.filter((record) => record.method === "session/prompt");
}

function promptRecord(records: readonly LogRecord[]): LogRecord | undefined {
  return promptRecords(records)[0];
}

async function promptCount(logPath: string): Promise<number> {
  return promptRecords(await readRecords(logPath)).length;
}

function startupPid(records: readonly LogRecord[]): number {
  const pid = records.find((record) => record.method === "startup")?.params.pid;
  if (typeof pid !== "number") throw new Error("The fake agent did not log its pid");
  return pid;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function partsOfType<T extends LanguageModelV3StreamPart["type"]>(parts: readonly LanguageModelV3StreamPart[], type: T): StreamPart<T>[] {
  return parts.filter((part): part is StreamPart<T> => part.type === type);
}

async function readStream(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const reader = stream.getReader();
  const parts: LanguageModelV3StreamPart[] = [];
  for (;;) {
    const result = await reader.read();
    if (result.done) return parts;
    parts.push(result.value);
  }
}

function userPrompt(text: string): LanguageModelV3CallOptions["prompt"] {
  return [{ role: "user", content: [{ type: "text", text }] }];
}

function request(messages: Messages, sessionID: string = SESSION_ID) {
  return { sessionID, model: MODEL_REF, system: [], messages, options: {} };
}

function requestMessage(id: string, role: "user" | "assistant", text: string): Messages[number] {
  return { id, role, content: [{ type: "text", text }] };
}

// The stored records and the request messages of one submitted turn; the earlier pair was never submitted.
function submittedTurn(text: string): { records: unknown[]; messages: Messages } {
  return {
    records: [
      { id: "msg-earlier", type: "user", text: "EARLIER USER" },
      { id: "msg-reply", type: "assistant", text: "EARLIER ASSISTANT" },
      { id: "msg-user", type: "user", text },
    ],
    messages: [
      requestMessage("msg-earlier", "user", "EARLIER USER"),
      requestMessage("msg-reply", "assistant", "EARLIER ASSISTANT"),
      requestMessage("msg-user", "user", text),
    ],
  };
}

function inputOptions(token: string): Turn["providerOptions"] {
  return { [PROVIDER_ID]: { [INPUT_OPTION]: token } };
}

// The host fires `prompt` when the user submits a message, before any request.
async function submitPrompt(fake: FakeContext, messageID: string, sessionID: string = SESSION_ID): Promise<void> {
  await fake.fireSession("prompt", { sessionID, messageID });
}

// The host's context hook for one request: it offers the input and writes its token into the request's options.
async function offer(fake: FakeContext, records: readonly unknown[], messages: Messages, sessionID: string = SESSION_ID): Promise<string> {
  fake.setStoredRecords(sessionID, records);
  const input = await fake.fireSession("context", { ...request(messages, sessionID), agent: "build", tools: {} });
  const token = input.options[INPUT_OPTION];
  if (typeof token !== "string") throw new Error("The context hook did not offer an input token");
  return token;
}

async function openModel(fake: FakeContext) {
  fake.runTransform();
  const input = await fake.fireAiSdk({ model: NEON_MODEL, package: SDK_PACKAGE, options: {} });
  const model = input.sdk?.languageModel(NEON_GROUP.id);
  if (!model) throw new Error("The sdk hook did not provide a language model");
  return model;
}

async function primaryHeaders(fake: FakeContext, sessionID: string = SESSION_ID): Promise<Record<string, string>> {
  const input = await fake.fireSession("model.request", {
    sessionID, agent: "build", model: MODEL_REF, kind: "primary", headers: { [SESSION_HEADER]: sessionID },
  });
  return input.headers;
}

async function turnFor(fake: FakeContext, token: string, sessionID: string = SESSION_ID): Promise<Turn> {
  return { headers: await primaryHeaders(fake, sessionID), providerOptions: inputOptions(token) };
}

async function offerTurn(fake: FakeContext, records: readonly unknown[], messages: Messages, sessionID: string = SESSION_ID): Promise<Turn> {
  return turnFor(fake, await offer(fake, records, messages, sessionID), sessionID);
}

// The user submitted "text" as message `msg-user`, and the request offers it.
async function submit(fake: FakeContext, text: string): Promise<Turn> {
  await submitPrompt(fake, "msg-user");
  const turn = submittedTurn(text);
  return offerTurn(fake, turn.records, turn.messages);
}

// The request that shows the same user message again, followed by a synthetic one and no assistant between.
async function replayTurn(fake: FakeContext): Promise<Turn> {
  return offerTurn(fake, [
    { id: "msg-user", type: "user", text: "hello" },
    { id: "msg-sub", type: "synthetic", text: "LEAK-SUBAGENT" },
  ], [requestMessage("msg-user", "user", "hello"), requestMessage("msg-sub", "user", "LEAK-SUBAGENT")]);
}

async function runTurn(model: Awaited<ReturnType<typeof openModel>>, turn: Turn, prompt: LanguageModelV3CallOptions["prompt"], extra: Partial<LanguageModelV3CallOptions> = {}): Promise<LanguageModelV3StreamPart[]> {
  const { stream } = await model.doStream({ prompt, headers: turn.headers, providerOptions: turn.providerOptions, ...extra });
  return readStream(stream);
}

function textOf(parts: readonly LanguageModelV3StreamPart[]): string {
  return partsOfType(parts, "text-delta").map((part) => part.delta).join("");
}

function noticeOnly(parts: readonly LanguageModelV3StreamPart[]): void {
  expect(textOf(parts)).toBe(NO_INPUT_NOTICE);
  expect(partsOfType(parts, "finish")[0]?.finishReason.unified).toBe("stop");
}

test("a submitted steer reaches the active agent and leaves the outbox", async () => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "steer" });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-user");
  const turn = await offerTurn(fake, [{ id: "msg-user", type: "user", text: "hold for steering" }], [requestMessage("msg-user", "user", "hold for steering")]);
  type Handler = (input: { sessionID: string; messageID: string; text: string }, commit: () => Promise<boolean>) => Promise<void>;
  let handler: Handler | undefined;
  const options: LanguageModelV3CallOptions = { prompt: userPrompt("hold for steering"), headers: turn.headers, providerOptions: turn.providerOptions };
  Object.defineProperty(options, Symbol.for("@opencode/plugin/steering"), { value: (next: Handler) => { handler = next; return () => { handler = undefined; }; } });
  const { stream } = await model.doStream(options);
  const output = readStream(stream);
  await waitForLog(logPath, "the initial prompt", records => promptRecords(records).length === 1);
  await waitFor(() => handler !== undefined, "steering registration");
  await submitPrompt(fake, "queued");
  await submitPrompt(fake, "steer-1");
  await handler!({ sessionID: SESSION_ID, messageID: "steer-1", text: "redirect to bravo" }, async () => true);
  const parts = await output;
  expect(partsOfType(parts, "finish")[0]?.finishReason.unified).toBe("stop");
  expect(fake.storage.get(OUTBOX_KEY)).toEqual(["queued"]);
  expect(fake.storage.get(`continuity:${SESSION_ID}`)).toMatchObject({ steers: [{ id: "steer-1" }] });
  const prompts = promptRecords(await readRecords(logPath));
  expect(prompts).toHaveLength(2);
  const native = partsOfType(parts, "finish")[0]?.providerMetadata?.antigravity;
  const records = [
    { id: "msg-user", type: "user", text: "hold for steering" },
    { id: "segment-1", type: "assistant", model: { providerID: PROVIDER_ID }, finish: "stop", rawFinish: "steered", content: [{ type: "text", text: "ready for steering" }] },
    { id: "steer-1", type: "user", text: "redirect to bravo" },
    { id: "reply-1", type: "assistant", model: { providerID: PROVIDER_ID }, finish: "stop", native, content: [{ type: "text", text: "redirect to bravo" }] },
    { id: "next", type: "user", text: "next message" },
  ];
  await submitPrompt(fake, "next");
  const next = await offerTurn(fake, records, [
    requestMessage("msg-user", "user", "hold for steering"),
    requestMessage("segment-1", "assistant", "ready for steering"),
    requestMessage("steer-1", "user", "redirect to bravo"),
    requestMessage("reply-1", "assistant", "redirect to bravo"),
    requestMessage("next", "user", "next message"),
  ]);
  const nextParts = await runTurn(model, next, userPrompt("next message"));
  expect(partsOfType(nextParts, "finish")[0]?.finishReason.unified).toBe("stop");
  expect(promptRecords(await readRecords(logPath))).toHaveLength(3);
});

test("steering requires pending input and a successful host promotion", async () => {
  let handler: SteeringHandler | undefined;
  let pending: string[] = [];
  let owned = true;
  let allowed = true;
  const sent: string[] = [];
  const handed: string[] = [];
  const saved: string[] = [];
  const steering = createSteering({
    sessionID: SESSION_ID, register: next => { handler = next; return () => {}; },
    owned: () => owned, pending: async () => pending,
    handover: async id => { handed.push(id); }, fail: error => { throw error; },
  });
  const close = steering.offer(text => { sent.push(text); return true; }, () => true, async () => allowed, async id => { saved.push(id); }, 1000);
  const input = { sessionID: SESSION_ID, messageID: "one", text: "redirect" };
  let commits = 0;
  const commit = async () => { commits++; return true; };
  await handler!(input, commit);
  pending = ["queued", "one"];
  owned = false;
  await handler!(input, commit);
  owned = true;
  allowed = false;
  await handler!(input, commit);
  allowed = true;
  await handler!({ ...input, text: "x".repeat(1000) }, commit);
  await handler!({ ...input, sessionID: OTHER_SESSION_ID }, commit);
  await handler!(input, async () => false);
  expect(commits).toBe(0);
  expect(sent).toEqual([]);
  await handler!(input, commit);
  await steering.drain();
  expect(commits).toBe(1);
  expect(sent).toEqual(["redirect"]);
  expect(handed).toEqual(["one"]);
  expect(saved).toEqual(["one"]);
  close();
});

test("a failed send after promotion leaves the input out of the outbox", async () => {
  let handler: SteeringHandler | undefined;
  let failure: Error | undefined;
  const handed: string[] = [];
  const steering = createSteering({
    sessionID: SESSION_ID, register: next => { handler = next; return () => {}; },
    owned: () => true, pending: async () => ["one"],
    handover: async id => { handed.push(id); }, fail: error => { failure = error; },
  });
  steering.offer(() => false, () => true, async () => true, async () => {}, 1000);
  await expect(handler!({ sessionID: SESSION_ID, messageID: "one", text: "redirect" }, async () => true)).rejects.toThrow("could not confirm");
  await expect(steering.drain()).rejects.toThrow("could not confirm");
  expect(failure).toBeDefined();
  expect(steering.committed).toBe(true);
  expect(handed).toEqual(["one"]);
});

test("a failed reservation write after dispatch fails steering explicitly", async () => {
  let handler: SteeringHandler | undefined;
  const handed: string[] = [];
  const sent: string[] = [];
  const steering = createSteering({
    sessionID: SESSION_ID, register: next => { handler = next; return () => {}; },
    owned: () => true, pending: async () => ["one"],
    handover: async id => { handed.push(id); }, fail: () => {},
  });
  steering.offer(text => { sent.push(text); return true; }, () => true, async () => true, async () => { throw new Error("disk"); }, 1000);
  await expect(handler!({ sessionID: SESSION_ID, messageID: "one", text: "redirect" }, async () => true)).rejects.toThrow("could not confirm");
  await expect(steering.drain()).rejects.toThrow("could not confirm");
  expect(sent).toEqual(["redirect"]);
  expect(handed).toEqual(["one"]);
});

test("concurrent steering promotions dispatch and record in order", async () => {
  let handler: SteeringHandler | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  const steering = createSteering({
    sessionID: SESSION_ID, register: next => { handler = next; return () => {}; },
    owned: () => true, pending: async () => ["one", "two"],
    handover: async id => { events.push(`handover ${id}`); }, fail: () => {},
  });
  steering.offer(text => { events.push(`send ${text}`); return true; }, () => true, async () => true, async id => { events.push(`record ${id}`); }, 1000);
  const first = handler!({ sessionID: SESSION_ID, messageID: "one", text: "first" }, async () => { await gate; return true; });
  const second = handler!({ sessionID: SESSION_ID, messageID: "two", text: "second" }, async () => true);
  release();
  await Promise.all([first, second]);
  await steering.drain();
  expect(events).toEqual(["send first", "handover one", "record one", "send second", "handover two", "record two"]);
});

test("a failed outbox handover after dispatch fails the turn", async () => {
  let handler: SteeringHandler | undefined;
  const sent: string[] = [];
  let failure: Error | undefined;
  const steering = createSteering({
    sessionID: SESSION_ID, register: next => { handler = next; return () => {}; },
    owned: () => true, pending: async () => ["one"],
    handover: async () => { throw new Error("disk"); }, fail: error => { failure = error; },
  });
  steering.offer(text => { sent.push(text); return true; }, () => true, async () => true, async () => {}, 1000);
  await expect(handler!({ sessionID: SESSION_ID, messageID: "one", text: "redirect" }, async () => true)).rejects.toThrow("could not confirm");
  await expect(steering.drain()).rejects.toThrow("could not confirm");
  expect(sent).toEqual(["redirect"]);
  expect(failure).toBeDefined();
});

test("ownership lost while the outbox write is pending does not replay the send", async () => {
  let handler: SteeringHandler | undefined;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const sent: string[] = [];
  let owned = true;
  const steering = createSteering({
    sessionID: SESSION_ID, register: next => { handler = next; return () => {}; },
    owned: () => owned, pending: async () => ["one"],
    handover: async () => { entered(); await gate; }, fail: () => {},
  });
  steering.offer(text => { sent.push(text); return true; }, () => true, async () => true, async () => {}, 1000);
  const offered = handler!({ sessionID: SESSION_ID, messageID: "one", text: "redirect" }, async () => true);
  await started;
  owned = false;
  release();
  await offered;
  expect(sent).toEqual(["redirect"]);
});

test.each([
  ["interruption notice", false, true],
  ["promoted user marker", true, false],
  ["marker and interruption notice", true, true],
] as const)("recovery removes uncertain steering IDs after restart using %s", async (_case, marked, notice) => {
  const original = await start({ cache: CACHE });
  await original.fake.context.storage.set(OUTBOX_KEY, ["uncertain", "fresh"]);
  const { fake, logPath } = await start({ cache: CACHE, carry: original.fake });
  const model = await openModel(fake);
  const records = [
    { id: "uncertain", type: "user", text: "possibly sent", ...(marked ? { metadata: { opencodeMidTurn: true } } : {}) },
    ...(notice ? [{ id: "notice", type: "synthetic", text: "interrupted", metadata: { notice: "steering-interrupted", steeringMessageIDs: ["uncertain"] } }] : []),
    { id: "fresh", type: "user", text: "new message" },
  ];
  const turn = await offerTurn(fake, records, [
    requestMessage("uncertain", "user", "possibly sent"),
    ...(notice ? [requestMessage("notice", "user", "interrupted")] : []),
    requestMessage("fresh", "user", "new message"),
  ]);
  const parts = await runTurn(model, turn, userPrompt("new message"));
  expect(partsOfType(parts, "finish")[0]?.finishReason.unified).toBe("stop");
  const sent = JSON.stringify(promptRecord(await readRecords(logPath))?.params);
  expect(sent).toContain("new message");
  expect(sent).not.toContain("possibly sent");
  expect(sent).not.toContain("interrupted");
  expect(fake.storage.get(OUTBOX_KEY)).toEqual([]);
});

test("recovery fails closed when the interrupted outbox entry cannot be removed", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  await fake.context.storage.set(OUTBOX_KEY, ["uncertain"]);
  await offer(fake, [], []);
  fake.failWrites(OUTBOX_KEY);
  const records = [
    { id: "uncertain", type: "user", text: "possibly sent" },
    { id: "notice", type: "synthetic", text: "interrupted", metadata: { notice: "steering-interrupted", steeringMessageIDs: ["uncertain"] } },
  ];
  await expect(offer(fake, records, [requestMessage("uncertain", "user", "possibly sent")])).rejects.toThrow("interrupted steering");
  expect(fake.storage.get(OUTBOX_KEY)).toEqual(["uncertain"]);
  expect(await promptCount(logPath)).toBe(0);
});

test("a malformed interruption notice cannot authorize replay", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  await fake.context.storage.set(OUTBOX_KEY, ["uncertain"]);
  const records = [
    { id: "uncertain", type: "user", text: "possibly sent" },
    { id: "notice", type: "synthetic", text: "interrupted", metadata: { notice: "steering-interrupted", steeringMessageIDs: null } },
  ];
  await expect(offer(fake, records, [requestMessage("uncertain", "user", "possibly sent")])).rejects.toThrow("interrupted steering");
  expect(await promptCount(logPath)).toBe(0);
});

test.each([
  ["session deny", "session"],
  ["agent deny", "agent"],
  ["agent read failure", "agent-error"],
  ["session read failure", "session-error"],
  ["no deny", "allow"],
] as const)("opaque shell through setup: %s", async (_description, scenario) => {
  const { fake, logPath, warnings } = await start({ cache: CACHE });
  const deny = { action: "shell", resource: "rm *", effect: "deny" as const };
  const assertions: Parameters<FakeContext["permission"]["assert"]>[0][] = [];
  const reads: string[] = [];
  Object.assign(fake.context.agent, {
    get: async ({ agentID, location }: Parameters<typeof fake.context.agent.get>[0]) => {
      reads.push(`agent:${agentID}:${location.directory}`);
      if (scenario === "agent-error") throw new Error("agent unavailable");
      return { data: { permissions: scenario === "agent" ? [deny] : [] } };
    },
  });
  Object.assign(fake.context.session, {
    get: async ({ sessionID }: Parameters<typeof fake.context.session.get>[0]) => {
      reads.push(`session:${sessionID}`);
      if (scenario === "session-error") throw new Error("session unavailable");
      return { permissions: scenario === "session" ? [deny] : [] };
    },
  });
  Object.assign(fake.permission, { assert: async (value: Parameters<FakeContext["permission"]["assert"]>[0]) => { assertions.push(value); } });
  const model = await openModel(fake);
  const text = "[agy-run:echo ']";
  await runTurn(model, await submit(fake, text), userPrompt(text));
  const records = await readRecords(logPath);
  const answer = records.find((record) => record.method === "permission-response");
  expect(answer?.params).toEqual({ outcome: "selected", optionId: scenario === "allow" ? "allow" : "deny" });
  expect(reads[0]).toBe(`agent:build:${dir}`);
  if (scenario !== "agent-error") expect(reads[1]).toBe(`session:${SESSION_ID}`);
  expect(assertions.map((item) => item.action)).toEqual(scenario === "allow" ? ["external_directory", "shell"] : []);
  if (scenario !== "allow") expect(warnings.some((message) => message.includes("unterminated-quote"))).toBe(true);
});

test("offers no provider and sets no title without a binary or cached models", async () => {
  const { fake } = await start({ binary: { present: false } });
  expect(fake.runTransform()).toEqual([]);
  const input = await fake.fireSession("title", request([requestMessage("m", "user", "Fix the parser")]));
  expect(input.result).toBeUndefined();
});

test("a cached SDK cannot consume a replacement plugin's submission", async () => {
  const cache = new Map<string, Awaited<ReturnType<typeof openModel>>>();
  async function resolveModel(fake: FakeContext) {
    const info = fake.runTransform()[0]!.info;
    const key = JSON.stringify([info.id, info.package, info.settings]);
    if (!cache.has(key)) cache.set(key, await openModel(fake));
    return cache.get(key)!;
  }
  const first = await start({ cache: CACHE });
  const original = await resolveModel(first.fake);
  expect(await resolveModel(first.fake)).toBe(original);
  await first.cleanup?.();
  const { fake, logPath } = await start({ cache: CACHE, carry: first.fake, existingConnection: true });
  const model = await resolveModel(fake);
  const parts = await runTurn(model, await submit(fake, "after update"), userPrompt("after update"));
  expect(textOf(parts)).toContain("echo: after update");
  expect(await promptCount(logPath)).toBe(1);
});

test("offers cached models grouped into one model with effort variants", async () => {
  const { fake } = await start({ binary: { present: false }, cache: CACHE });
  const [added] = fake.runTransform();
  expect(added?.info).toEqual({
    id: PROVIDER_ID, name: PROVIDER_NAME, activation: "enabled", package: PROVIDER_PACKAGE,
    settings: { openchamberAntigravityActivation: expect.any(String) },
  });
  expect(added?.models.map((model) => model.id)).toEqual(["gemini-4-neon", "gemini-pro-orchestrator"]);
  expect(added?.models[0]?.name).toBe("Gemini 4 Neon");
  expect(added?.models[0]?.variants.map((variant) => variant.id)).toEqual(["low", "high"]);
  expect(added?.models[1]?.variants).toEqual([]);
});

test("a removed account leaves the enabled provider and models listed", async () => {
  const { fake } = await start({ cache: CACHE, removedConnection: true });
  await idle();
  const [provider] = fake.runTransform();
  expect(provider?.info.activation).toBe("enabled");
  expect(fake.integration.listed()).toBe(true);
  expect(provider?.models.length).toBeGreaterThan(0);
  expect(fake.integration.connectCalls).toHaveLength(0);
  expect(fake.integration.registered()).toBe(true);
});

test("an older host without integration still lists the enabled provider", async () => {
  const { fake } = await start({ cache: CACHE, withoutIntegration: true });
  const [provider] = fake.runTransform();
  expect(provider?.info.activation).toBe("enabled");
  expect(fake.integration.listed()).toBe(true);
  expect(provider?.models.length).toBeGreaterThan(0);
});

test("the fake host lists a provider only after it is offered", async () => {
  const { fake } = await start({ cache: CACHE, catalog: false });
  expect(fake.integration.listed()).toBe(false);
  fake.runTransform();
  expect(fake.integration.listed()).toBe(true);
});

test("cached models connect the provider after the catalog is built", async () => {
  const { fake } = await start({ cache: CACHE });
  await waitFor(() => fake.integration.connections.length === 1, "cached models to connect");
  expect(fake.integration.methods).toHaveLength(1);
});

test("cleanup prevents a pending provider lookup from connecting", async () => {
  const { fake, cleanup } = await start({ cache: CACHE, catalog: false });
  let release = (): void => {};
  let entered = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  fake.integration.holdActive(held, entered);
  fake.runTransform();
  await started;
  await cleanup?.();
  release();
  await idle();
  expect(fake.integration.connectCalls).toHaveLength(0);
});

test("discovered models connect the provider", async () => {
  const { fake } = await start();
  await waitFor(() => fake.integration.connections.length === 1, "discovered models to connect");
});

test("an authentication failure during a turn reports sign-in needed", async () => {
  const { fake } = await start({ cache: CACHE, agentMode: "auth-init" });
  await waitFor(() => fake.integration.connections.length === 1, "cached models to connect");
  const model = await openModel(fake);
  await expect(runTurn(model, await submit(fake, "hello"), userPrompt("hello"))).rejects.toThrow(AUTH_REQUIRED_HINT);
  await waitFor(() => fake.integration.statusCalls.length > 0, "the authentication status");
  expect(fake.integration.connections[0]?.status).toEqual({ status: "needs_auth", message: AUTH_REQUIRED_HINT });
});

test("an authentication failure during discovery reports sign-in needed", async () => {
  const { fake } = await start({ existingConnection: true, agentMode: "auth-init" });
  await waitFor(() => fake.integration.statusCalls.length > 0, "the discovery authentication status");
  expect(fake.integration.connections[0]?.status).toEqual({ status: "needs_auth", message: AUTH_REQUIRED_HINT });
});

test("a foreign provider gets no integration or connection", async () => {
  const { fake } = await start({ cache: CACHE, foreignProvider: true });
  await idle();
  expect(fake.integration.methods).toEqual([]);
  expect(fake.integration.connections).toEqual([]);
});

test("leaves another plugin's antigravity provider and its hooks untouched", async () => {
  const { fake } = await start({ cache: CACHE });
  expect(fake.runTransform(true)).toEqual([]);
  const sdk = await fake.fireAiSdk({ model: NEON_MODEL, package: SDK_PACKAGE, options: {} });
  expect(sdk.sdk).toBeUndefined();
  const headers = await fake.fireSession("model.request", { sessionID: SESSION_ID, agent: "build", model: MODEL_REF, kind: "primary", headers: {} });
  expect(headers.headers).toEqual({});
  const title = await fake.fireSession("title", request([requestMessage("m", "user", "Fix the parser")]));
  expect(title.result).toBeUndefined();
  fake.setStoredRecords(SESSION_ID, [{ id: "m", type: "user", text: "Fix the parser" }]);
  const compaction = await fake.fireSession("compaction", { ...request([requestMessage("m", "user", "Fix the parser")]), agent: "build", tools: {} });
  expect(compaction.result).toBeUndefined();
  const retry = await fake.fireSession("retry", { sessionID: SESSION_ID, agent: "build", model: MODEL_REF, error: new Error("boom"), attempt: 1, decision: { retry: true, delay: 1000 } });
  expect(retry.decision).toEqual({ retry: true, delay: 1000 });
});

test("a remote workspace registers no hooks, provider or event subscription", async () => {
  const { fake, cleanup } = await start({ cache: CACHE, workspaceID: "remote-workspace" });
  expect(cleanup).toBeUndefined();
  expect(fake.registrations).toEqual([]);
  expect(fake.subscriptions).toEqual([]);
});

test("discovers models from the agent, caches them, and offers the grouped list", async () => {
  const { fake, logPath, warnings } = await start();
  fake.runTransform();
  await waitFor(() => fake.reloadCount() === 1, "the discovered model list");
  const added = fake.runTransform();
  expect(added[0]?.models.map((model) => model.id)).toEqual(["gemini-4-neon", "claude-sonnet-5-5", "gemini-pro-orchestrator"]);
  expect(added[0]?.models[0]?.variants.map((variant) => variant.id)).toEqual(["low", "high"]);
  expect(fake.storage.get(MODEL_KEY)).toEqual([
    { slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { slug: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
    { slug: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
    { slug: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  ]);
  expect(fake.reloadCount()).toBe(1);
  const methods = (await waitForLog(logPath, "the discovery session to close", (records) => records.some((record) => record.method === "session/close")))
    .map((record) => record.method);
  expect(methods).toContain("session/new");
  expect(methods).not.toContain("session/prompt");
  expect(warnings).toEqual([]);
});

test("discovery waits for the host to build its catalog", async () => {
  const { fake, logPath } = await start({ catalog: false });
  await idle();
  expect(await readRecords(logPath)).toEqual([]);
  fake.runTransform();
  await waitFor(() => fake.reloadCount() === 1, "the discovered model list");
});

test("discovery starts no agent when another plugin takes the provider before its attempt", async () => {
  const { fake, logPath } = await start({ catalog: false });
  fake.runTransform();
  fake.runTransform(true);
  await idle();
  expect(await readRecords(logPath)).toEqual([]);
  expect(fake.reloadCount()).toBe(0);
  expect(fake.storage.has(MODEL_KEY)).toBe(false);
});

test("a foreign antigravity provider starts no agent and stores nothing", async () => {
  const { fake, logPath } = await start({ foreignProvider: true });
  await idle();
  expect(await readRecords(logPath)).toEqual([]);
  expect(fake.storage.size).toBe(0);
  expect(fake.reloadCount()).toBe(0);
});

test("discovery keeps trying after an attempt that found the plugin unowned, once ownership returns", async () => {
  const { fake, logPath } = await start({ catalog: false, discoveryDelaysMs: [0, 300] });
  fake.runTransform();
  fake.runTransform(true);
  await idle();
  expect(await readRecords(logPath)).toEqual([]);
  expect(fake.reloadCount()).toBe(0);
  fake.runTransform();
  await waitFor(() => fake.reloadCount() === 1, "the discovered model list after ownership returned");
});

test("a model list from a turn is stored while the plugin owns the provider", async () => {
  const { fake } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await runTurn(model, await submit(fake, "hello"), userPrompt("hello"));
  expect(fake.reloadCount()).toBe(1);
  expect(fake.storage.get(MODEL_KEY)).not.toEqual(CACHE_STORED);
});

test("a model list that arrives after another plugin took the provider is not stored", async () => {
  const { fake } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const turn = await submit(fake, "hello");
  fake.runTransform(true);
  await runTurn(model, turn, userPrompt("hello"));
  expect(fake.reloadCount()).toBe(0);
  expect(fake.storage.get(MODEL_KEY)).toEqual(CACHE_STORED);
});

test("a submitted prompt is sent, and only it: the earlier messages of the request stay with the host", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const turn = await submit(fake, "hello");
  const prompt: LanguageModelV3CallOptions["prompt"] = [
    { role: "system", content: "SYSTEM SECRET" },
    { role: "user", content: [{ type: "text", text: "EARLIER USER" }] },
    { role: "assistant", content: [{ type: "text", text: "EARLIER ASSISTANT" }] },
    { role: "user", content: [{ type: "text", text: "LEAK-REQUEST" }] },
  ];
  const tools = [{ type: "function" as const, name: "read_file", inputSchema: { type: "object" as const, properties: {} } }];
  const parts = await runTurn(model, turn, prompt, { tools });
  expect(partsOfType(parts, "finish")[0]?.usage.inputTokens.total).toBe(1234);
  expect(textOf(parts)).toContain("echo: hello");
  const sent = JSON.stringify(promptRecord(await readRecords(logPath))?.params);
  expect(sent).toContain("hello");
  for (const forbidden of ["SYSTEM SECRET", "EARLIER USER", "EARLIER ASSISTANT", "LEAK-REQUEST", "read_file"]) expect(sent).not.toContain(forbidden);
});

test("a request message without an id is skipped and the user message next to it is sent", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-user");
  const messages: Messages = [{ role: "user", content: [{ type: "text", text: "SYSTEM UPDATE" }] }, requestMessage("msg-user", "user", "hello")];
  const token = await offer(fake, [{ id: "msg-user", type: "user", text: "hello" }], messages);
  await runTurn(model, await turnFor(fake, token), userPrompt("hello"));
  const sent = JSON.stringify(promptRecord(await readRecords(logPath))?.params);
  expect(sent).toContain("hello");
  expect(sent).not.toContain("SYSTEM UPDATE");
});

test.each(["oversized", "unsupported"])("a %s report leaves a simultaneous user submission intact", async condition => {
  const { fake, logPath } = await start({ cache: CACHE, ...(condition === "oversized" ? { agentMode: "embedded-context" } : {}) });
  const model = await openModel(fake);
  await submitPrompt(fake, "submission");
  const text = "report".repeat(condition === "oversized" ? 30000 : 1);
  fake.setStoredRecords(SESSION_ID, [
    { id: "submission", type: "user", text: "new instruction" },
    { id: "report", type: "synthetic", text, metadata: { source: "subagent", childID: "child" } },
  ]);
  const event = { ...request([requestMessage("submission", "user", "new instruction"), requestMessage("report", "user", text)]), agent: "build", tools: {} };
  Object.defineProperty(event, Symbol.for("@opencode/plugin/background-delivery"), { value: () => ["report"] });
  const token = (await fake.fireSession("context", event)).options[INPUT_OPTION];
  if (typeof token !== "string") throw new Error("Missing input token");
  const parts = await runTurn(model, await turnFor(fake, token), userPrompt("new instruction"));
  expect(textOf(parts)).toContain("background result");
  expect(promptRecord(await readRecords(logPath))?.params.prompt).toEqual([{ type: "text", text: "new instruction" }]);
});

test("an omitted oversized report does not consume the history budget", async () => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  await submitPrompt(fake, "submission");
  const report = "report".repeat(30000);
  const prior = { id: "prior", type: "assistant", model: OTHER_MODEL, finish: "stop", content: [{ type: "text", text: "earlier answer" }] };
  fake.setStoredRecords(SESSION_ID, [prior, { id: "submission", type: "user", text: "new instruction" },
    { id: "report", type: "synthetic", text: report, metadata: { source: "subagent", childID: "child" } }]);
  const event = { ...request([requestMessage("prior", "assistant", "earlier answer"), requestMessage("submission", "user", "new instruction"), requestMessage("report", "user", report)]), agent: "build", tools: {} };
  Object.defineProperty(event, Symbol.for("@opencode/plugin/background-delivery"), { value: () => ["report"] });
  const token = (await fake.fireSession("context", event)).options[INPUT_OPTION];
  if (typeof token !== "string") throw new Error("Missing input token");
  const result = await runTurn(model, await turnFor(fake, token), userPrompt("new instruction"));
  expect(textOf(result)).toContain("background result");
  expect(historyParts(promptRecord(await readRecords(logPath)))[0]?.resource?.text).toContain("earlier answer");
});

test.each([true, false])("a report and Build approval respect the outbox and verified plan, failed read: %s", async failed => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  await submitPrompt(fake, "approval");
  const records = [
    { id: "plan", type: "assistant", agent: "plan", model: MODEL_REF, finish: "stop",
      content: [{ type: "text", text: "VERIFIED PLAN" }],
      native: { acpBackend: "antigravity", acp: { openCodeSessionID: SESSION_ID, cwd: dir, cursor: "plan" } } },
    { id: "approval", type: "user", text: "implement" },
    { id: "result", type: "synthetic", text: "REPORT", metadata: { source: "subagent", childID: "child" } },
  ];
  fake.setStoredRecords(SESSION_ID, records);
  if (failed) fake.failReads(OUTBOX_KEY);
  const event = { ...request([requestMessage("plan", "assistant", "VERIFIED PLAN"), requestMessage("approval", "user", "implement"),
    requestMessage("result", "user", "REPORT")]), agent: "build", tools: {} };
  Object.defineProperty(event, Symbol.for("@opencode/plugin/background-delivery"), { value: () => ["result"] });
  const context = fake.fireSession("context", event);
  if (failed) {
    await expect(context).rejects.toThrow("pending messages");
    expect(await promptCount(logPath)).toBe(0);
    return;
  }
  const token = (await context).options[INPUT_OPTION];
  if (typeof token !== "string") throw new Error("Missing input token");
  await runTurn(model, await turnFor(fake, token), userPrompt("implement"));
  const sent = JSON.stringify(promptRecord(await readRecords(logPath))?.params.prompt);
  for (const value of ["VERIFIED PLAN", "implement", "REPORT"]) expect(sent).toContain(value);
});

test.each([false, true])("a live background report reaches ACP once as context, unverified page: %s", async withPage => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  const text = '<background-result kind="subagent" sessionID="ses_child" state="completed" description="review">review ready</background-result>';
  const records = [{ id: "msg-report", type: "synthetic", text, metadata: { source: "subagent", childID: "ses_child", agent: "critic", state: "completed" } }];
  let available = true;
  const messages = [requestMessage("msg-report", "user", text)];
  const page = { id: "page", type: "synthetic", text: "UNVERIFIED PAGE", metadata: { source: "openchamber-page-answer", callId: "call", outcome: "answered" } };
  if (withPage) messages.push(requestMessage(page.id, "user", page.text));
  const event = { ...request(messages), agent: "build", tools: {} };
  fake.setStoredRecords(SESSION_ID, withPage ? [...records, page] : records);
  Object.defineProperty(event, Symbol.for("@opencode/plugin/background-delivery"), {
    value(mode: string) {
      if (!available) return [];
      if (mode === "claim") available = false;
      return ["msg-report"];
    },
  });
  const offerReport = async () => {
    const token = (await fake.fireSession("context", event)).options[INPUT_OPTION];
    if (typeof token !== "string") throw new Error("Missing input token");
    return turnFor(fake, token);
  };
  await runTurn(model, await offerReport(), userPrompt(text));
  expect(await promptCount(logPath)).toBe(1);
  const prompt = promptRecord(await readRecords(logPath))?.params.prompt;
  expect(JSON.stringify(prompt)).not.toContain(page.text);
  expect(prompt).toMatchObject([{ type: "resource", resource: { text: expect.stringContaining("review ready") } }, { type: "text" }]);
  const replay = await runTurn(model, await offerReport(), userPrompt(text));
  if (withPage) expect(textOf(replay)).toContain("could not be confirmed");
  else noticeOnly(replay);
  expect(await promptCount(logPath)).toBe(1);
});

test("a request whose only new message is synthetic sends nothing and says so", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const records = [
    { id: "msg-earlier", type: "user", text: "EARLIER USER" },
    { id: "msg-reply", type: "assistant", text: "EARLIER ASSISTANT" },
    { id: "msg-sub", type: "synthetic", text: "LEAK-SUBAGENT" },
  ];
  const messages: Messages = [
    requestMessage("msg-earlier", "user", "EARLIER USER"),
    requestMessage("msg-reply", "assistant", "EARLIER ASSISTANT"),
    requestMessage("msg-sub", "user", "LEAK-SUBAGENT"),
  ];
  noticeOnly(await runTurn(model, await offerTurn(fake, records, messages), userPrompt("summarize")));
  expect(await readRecords(logPath)).toEqual([]);
  expect(fake.storage.has(CONVERSATION_KEY)).toBe(false);
});

test.each([false, true])("a verified page answer survives storage failure or a large report, with report: %s", async withReport => {
  let claimed = false;
  const token = randomUUID();
  const modes: string[] = [];
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401); response.end(); return; }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { pageAnswer: { mode: string; sessionID: string; answers: { messageID: string }[] } };
      modes.push(body.pageAnswer.mode);
      const status = claimed ? "consumed" : body.pageAnswer.mode === "verify" ? "verified" : "claimed";
      if (status === "claimed") claimed = true;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ results: body.pageAnswer.answers.map(({ messageID }) => ({ messageID, status })) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("listener missing");
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context", callbackURL: `http://127.0.0.1:${address.port}/api/openchamber/agent-tool`, callbackToken: token });
  const model = await openModel(fake);
  if (!withReport) fake.failWrites(OUTBOX_KEY);
  const records = [{ id: "page", type: "synthetic", text: "selected blue", metadata: { source: "openchamber-page-answer", callId: "call", outcome: "answered" } }];
  const messages: Messages = [requestMessage("page", "user", "selected blue")];
  if (withReport) {
    const report = { id: "large", type: "synthetic", text: "x".repeat(140000), metadata: { source: "subagent" } };
    fake.setStoredRecords(SESSION_ID, [...records, report]);
    const event = { ...request([...messages, requestMessage(report.id, "user", report.text)]), agent: "build", tools: {} };
    Object.defineProperty(event, Symbol.for("@opencode/plugin/background-delivery"), { value: () => ["large"] });
    const key = (await fake.fireSession("context", event)).options[INPUT_OPTION];
    if (typeof key !== "string") throw new Error("Missing input token");
    await runTurn(model, await turnFor(fake, key), userPrompt("ignored"));
  } else await runTurn(model, await offerTurn(fake, records, messages), userPrompt("ignored"));
  const log = await readRecords(logPath);
  expect(JSON.stringify(promptRecord(log)?.params)).not.toContain("attached background results");
  expect(JSON.stringify(promptRecord(log)?.params)).toContain("selected blue");
  expect(JSON.stringify(log)).not.toContain(token);
  const replay = await runTurn(model, await offerTurn(fake, records, messages), userPrompt("ignored"));
  expect(textOf(replay)).toContain("could not be confirmed");
  expect(await promptCount(logPath)).toBe(1);
  expect(modes).toEqual(["verify", "claim", "verify"]);
});

test("a failed session read sends nothing and says so", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-user");
  fake.failContextReads(true);
  const turn = submittedTurn("hello");
  noticeOnly(await runTurn(model, await offerTurn(fake, turn.records, turn.messages), userPrompt("hello")));
  expect(await readRecords(logPath)).toEqual([]);
});

test("a request without the input token sends nothing and says so", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await submit(fake, "hello");
  const headers = { [KIND_HEADER]: "primary", [SESSION_HEADER]: SESSION_ID, [AGENT_HEADER]: "build" };
  noticeOnly(await runTurn(model, { headers, providerOptions: {} }, userPrompt("hello")));
  expect(await readRecords(logPath)).toEqual([]);
  expect(fake.storage.has(CONVERSATION_KEY)).toBe(false);
});

test("a token offered for one session is not honored in another session's request", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const turn = await submit(fake, "hello");
  const other: Turn = {
    headers: { [KIND_HEADER]: "primary", [SESSION_HEADER]: OTHER_SESSION_ID, [AGENT_HEADER]: "build" },
    providerOptions: turn.providerOptions,
  };
  noticeOnly(await runTurn(model, other, userPrompt("hello")));
  expect(await promptCount(logPath)).toBe(0);
});

test("a token is honored once: the same token again sends nothing", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const turn = await submit(fake, "hello");
  expect(textOf(await runTurn(model, turn, userPrompt("hello")))).toContain("echo: hello");
  noticeOnly(await runTurn(model, turn, userPrompt("hello")));
  expect(await promptCount(logPath)).toBe(1);
});

test("a sent prompt is not sent again, also after a restart over the same storage", async () => {
  const first = await start({ cache: CACHE });
  const model = await openModel(first.fake);
  expect(textOf(await runTurn(model, await submit(first.fake, "hello"), userPrompt("hello")))).toContain("echo: hello");
  expect(first.fake.storage.get(OUTBOX_KEY)).toEqual([]);
  noticeOnly(await runTurn(model, await replayTurn(first.fake), userPrompt("summarize")));
  expect(await promptCount(first.logPath)).toBe(1);

  await first.cleanup?.();
  const second = await start({ cache: CACHE, carry: first.fake });
  const restarted = await openModel(second.fake);
  noticeOnly(await runTurn(restarted, await replayTurn(second.fake), userPrompt("summarize")));
  expect(await promptCount(second.logPath)).toBe(1);
});

test("a revert that removes the confirmed reply opens a fresh conversation", async () => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  const records = [
    { id: "msg-a", type: "user", text: "A-TEXT" },
    { id: "msg-b", type: "user", text: "B-TEXT" },
  ];
  await submitPrompt(fake, "msg-a");
  await submitPrompt(fake, "msg-b");
  const both = await offerTurn(fake, records, [requestMessage("msg-a", "user", "A-TEXT"), requestMessage("msg-b", "user", "B-TEXT")]);
  await runTurn(model, both, userPrompt("both"));
  expect(JSON.stringify(promptRecords(await readRecords(logPath)))).toContain("A-TEXT");

  await submitPrompt(fake, "msg-c");
  const reverted = await offerTurn(fake, [...records, { id: "msg-c", type: "user", text: "C-TEXT" }], [
    requestMessage("msg-a", "user", "A-TEXT"),
    requestMessage("msg-c", "user", "C-TEXT"),
  ]);
  const result = await runTurn(model, reverted, userPrompt("c"));
  const prompts = promptRecords(await readRecords(logPath));
  expect(prompts).toHaveLength(2);
  expect(prompts[0]?.params.sessionId).not.toBe(prompts[1]?.params.sessionId);
  expect(JSON.stringify(prompts[1]?.params)).toContain("A-TEXT");
  expect(JSON.stringify(prompts[1]?.params)).not.toContain("B-TEXT");
  expect(textOf(result)).toContain(PARTIAL_NOTICE);
});

test("a session that never submitted a prompt sends nothing, even with a stored user record in its slice", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const turn = await offerTurn(fake, [{ id: "msg-copy", type: "user", text: "FORKED-COPY" }], [requestMessage("msg-copy", "user", "FORKED-COPY")], FORK_SESSION_ID);
  noticeOnly(await runTurn(model, turn, userPrompt("FORKED-COPY")));
  expect(await readRecords(logPath)).toEqual([]);
});

function storedReply(id: string, parts: LanguageModelV3StreamPart[]) {
  const native = parts.find(part => part.type === "finish")?.providerMetadata?.antigravity;
  return { id, type: "assistant", model: MODEL_REF, native, finish: "stop", content: [{ type: "text", text: textOf(parts) }] };
}

function historyParts(prompt: LogRecord | undefined) {
  const parts = prompt?.params.prompt as { type: string; resource?: { uri?: string; text?: string } }[];
  return parts.filter(part => part.type === "resource" && part.resource?.uri === "openchamber://context/conversation-history.json");
}

test("compaction replaces a live binding and the next turn continues its replacement", async () => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-a");
  await runTurn(model, await offerTurn(fake, [TWO_RECORDS[0]], [TWO_MESSAGES[0]!]), userPrompt("A-TEXT"));
  const summary = "Verified summary";
  const checkpoint = `<conversation-checkpoint>\nold\n<summary>\n${summary}\n</summary>\n\n<recent-context>\nPRIVATE RECENT TEXT\n</recent-context>\n</conversation-checkpoint>`;
  const compacted = { id: "compact", type: "compaction", status: "completed", summary, metadata: { keepID: "old", recent: "PRIVATE RECENT TEXT" } };
  const reply = { id: "foreign", type: "assistant", model: OTHER_MODEL, finish: "stop", content: [{ type: "text", text: "later answer" }] };
  const records = [compacted, reply, TWO_RECORDS[1]];
  const messages = [requestMessage("compact", "user", checkpoint), requestMessage("foreign", "assistant", "later answer"), TWO_MESSAGES[1]!];
  await submitPrompt(fake, "msg-b");
  const second = await runTurn(model, await offerTurn(fake, records, messages), userPrompt("B-TEXT"));
  let prompts = promptRecords(await readRecords(logPath));
  expect(prompts[1]?.params.sessionId).not.toBe(prompts[0]?.params.sessionId);
  const history = historyParts(prompts[1])[0]?.resource?.text ?? "";
  expect(history).toContain(summary);
  expect(history).toContain("later answer");
  expect(history).not.toContain("PRIVATE RECENT TEXT");
  expect(textOf(second)).toContain(PARTIAL_NOTICE);
  const thirdRecord = { id: "msg-c", type: "user", text: "C-TEXT" };
  await submitPrompt(fake, "msg-c");
  const third = await runTurn(model, await offerTurn(fake, [...records, storedReply("local", second), thirdRecord], [
    ...messages, requestMessage("local", "assistant", textOf(second)), requestMessage("msg-c", "user", "C-TEXT"),
  ]), userPrompt("C-TEXT"));
  prompts = promptRecords(await readRecords(logPath));
  expect(prompts[2]?.params.sessionId).toBe(prompts[1]?.params.sessionId);
  expect(historyParts(prompts[2])).toEqual([]);
  expect(textOf(third)).not.toContain(PARTIAL_NOTICE);
  expect(textOf(third)).not.toContain(FRESH_NOTICE);
});

test.each([false, true])("interrupted live turn continues safely after restart=%s", async restart => {
  const first = await start({ cache: CACHE, agentMode: "embedded-context" });
  let fake = first.fake;
  let model = await openModel(fake);
  const initial = { id: "msg-a", type: "user", text: "[slow]" };
  await submitPrompt(fake, "msg-a");
  const offered = await offerTurn(fake, [initial], [requestMessage("msg-a", "user", "[slow]")]);
  const controller = new AbortController();
  const { stream } = await model.doStream({ prompt: userPrompt("[slow]"), headers: offered.headers, providerOptions: offered.providerOptions, abortSignal: controller.signal });
  const reader = stream.getReader();
  let visible = "";
  while (!visible) {
    const next = await reader.read();
    if (next.done) throw new Error("Slow prompt ended before updating");
    if (next.value.type === "text-delta") visible += next.value.delta;
  }
  controller.abort();
  await reader.read().catch(() => undefined);
  await waitForLog(first.logPath, "cancellation", records => records.some(item => item.method === "session/cancel"));
  if (restart) {
    await first.cleanup?.();
    const next = await start({ cache: CACHE, carry: fake, agentMode: "embedded-context" });
    fake = next.fake;
    model = await openModel(fake);
  }
  const interrupted = { id: "interrupted", type: "assistant", model: MODEL_REF, error: { type: "aborted", message: "Step interrupted" }, content: [{ type: "text", text: visible }] };
  await submitPrompt(fake, "msg-b");
  const result = await runTurn(model, await offerTurn(fake, [initial, interrupted, TWO_RECORDS[1]], [
    requestMessage("msg-a", "user", "[slow]"), requestMessage("interrupted", "assistant", visible), TWO_MESSAGES[1]!,
  ]), userPrompt("B-TEXT"));
  const prompts = promptRecords(await readRecords(first.logPath));
  if (!restart) {
    expect(prompts[1]?.params.sessionId).toBe(prompts[0]?.params.sessionId);
    expect(historyParts(prompts[1])).toEqual([]);
    expect(textOf(result)).not.toContain(FRESH_NOTICE);
    expect(textOf(result)).not.toContain(PARTIAL_NOTICE);
  } else {
    expect(prompts[1]?.params.sessionId).not.toBe(prompts[0]?.params.sessionId);
    expect(historyParts(prompts[1])[0]?.resource?.text).toContain("[slow]");
    expect(historyParts(prompts[1])[0]?.resource?.text).toContain(visible);
  }
});

test("a failed first switch can be retried", async () => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  const foreign = { id: "foreign", type: "assistant", model: OTHER_MODEL, finish: "stop", content: [{ type: "text", text: "other answer" }] };
  const failed = { id: "failed", type: "assistant", model: MODEL_REF, error: { type: "aborted" }, content: [] };
  const current = { id: "msg-c", type: "user", text: "C-TEXT" };
  await submitPrompt(fake, "msg-b");
  await submitPrompt(fake, "msg-c");
  await runTurn(model, await offerTurn(fake, [TWO_RECORDS[0], foreign, TWO_RECORDS[1], failed, current], [
    TWO_MESSAGES[0]!, requestMessage("foreign", "assistant", "other answer"), TWO_MESSAGES[1]!, requestMessage("failed", "assistant", ""), requestMessage("msg-c", "user", "C-TEXT"),
  ]), userPrompt("C-TEXT"));
  expect(historyParts(promptRecord(await readRecords(logPath)))[0]?.resource?.text).toContain("other answer");
});

test("failed tools and reasoning-only interrupted replies do not block history", async () => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  const failed = { id: "failed", type: "assistant", model: OTHER_MODEL, content: [{ type: "tool", id: "tool", name: "shell", state: { status: "error" } }] };
  const interrupted = { id: "interrupted", type: "assistant", model: OTHER_MODEL, error: {}, content: [{ type: "reasoning", text: "private" }] };
  const completed = { id: "complete", type: "assistant", model: OTHER_MODEL, finish: "stop", content: [{ type: "text", text: "completed answer" }] };
  await submitPrompt(fake, "msg-b");
  const result = await runTurn(model, await offerTurn(fake, [TWO_RECORDS[0], failed, interrupted, completed, TWO_RECORDS[1]], [
    TWO_MESSAGES[0]!, requestMessage("failed", "assistant", ""), requestMessage("complete", "assistant", "completed answer"), TWO_MESSAGES[1]!,
  ]), userPrompt("B-TEXT"));
  expect(historyParts(promptRecord(await readRecords(logPath)))[0]?.resource?.text).toContain("completed answer");
  expect(textOf(result)).not.toContain(FRESH_NOTICE);
  expect(textOf(result)).not.toContain(PARTIAL_NOTICE);
});

test("shell records and unanswered user messages do not block history", async () => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-b");
  await runTurn(model, await offerTurn(fake, [TWO_RECORDS[0], { id: "shell", type: "shell", text: "command" }, TWO_RECORDS[1]], TWO_MESSAGES), userPrompt("B-TEXT"));
  expect(historyParts(promptRecord(await readRecords(logPath)))[0]?.resource?.text).toContain("A-TEXT");
});

test("switching from plan to build on the same model continues the existing conversation", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await submitPrompt(fake, "plan-user");
  const planMessages: Messages = [requestMessage("plan-user", "user", "make a plan")];
  fake.setStoredRecords(SESSION_ID, [{ type: "user", id: "plan-user", text: "make a plan" }]);
  const planContext = await fake.fireSession("context", { ...request(planMessages), agent: "plan", tools: {} });
  const planToken = planContext.options[INPUT_OPTION];
  if (typeof planToken !== "string") throw new Error("The plan context did not offer an input token");
  const planRequest = await fake.fireSession("model.request", {
    sessionID: SESSION_ID, agent: "plan", model: MODEL_REF, kind: "primary", headers: { [SESSION_HEADER]: SESSION_ID },
  });
  const plan = await runTurn(model, { headers: planRequest.headers, providerOptions: inputOptions(planToken) }, userPrompt("make a plan"));

  await submitPrompt(fake, "build-user");
  const records = [
    { type: "user", id: "plan-user", text: "make a plan" },
    { ...storedReply("plan-reply", plan), agent: "plan" },
    { type: "user", id: "build-user", text: "implement it" },
  ];
  const messages: Messages = [
    requestMessage("plan-user", "user", "make a plan"),
    requestMessage("plan-reply", "assistant", textOf(plan)),
    requestMessage("build-user", "user", "implement it"),
  ];
  const parts = await runTurn(model, await offerTurn(fake, records, messages), [
    { role: "assistant", content: [{ type: "text", text: "visible plan" }] },
    ...userPrompt("implement it"),
  ]);
  const prompts = promptRecords(await readRecords(logPath));
  expect(prompts).toHaveLength(2);
  expect(prompts[1]?.params.sessionId).toBe(prompts[0]?.params.sessionId);
  expect(textOf(parts)).not.toContain(FRESH_NOTICE);
  expect(textOf(parts)).toContain("echo: implement it");
});

test.each([
  ["advertised embedded context", "embedded-context", true, true],
  ["no embedded context capability", undefined, true, false],
  ["different original directory", "embedded-context", false, false],
  ["filtered plan", "embedded-context", true, false],
] as const)("a fork upgrade with %s preserves the context boundary", async (_description, agentMode, sameDirectory, includePlan) => {
  const { fake, logPath } = await start({ cache: CACHE, ...(agentMode ? { agentMode } : {}) });
  const model = await openModel(fake);
  const plan = "VISIBLE PLAN: update the parser, then test it";
  const approval = "APPROVED: implement the plan";
  const records = [
    ...(includePlan ? [{ type: "assistant", model: OTHER_MODEL, id: "older", finish: "stop", content: [{ type: "text", text: "earlier" }] }] : []),
    { type: "user", id: "old-user-id", text: "HISTORIC USER INPUT" },
    {
      type: "assistant", id: "old-assistant-id", agent: "plan", model: MODEL_REF,
      metadata: { acpBackend: "antigravity" },
      native: { acpBackend: "antigravity", acp: { openCodeSessionID: FORK_SESSION_ID, cwd: sameDirectory ? dir : join(dir, "other"), cursor: "old-assistant-id", sessionId: "external-private-id", legacy: false } },
      finish: "stop",
      content: [
        { type: "text", text: plan },
        { type: "reasoning", text: "PRIVATE REASONING" },
        { type: "tool-call", input: { command: "PRIVATE TOOL ARGUMENT" } },
      ],
    },
    { type: "user", id: "approval-id", text: approval },
  ];
  const messages: Messages = [
    requestMessage("old-user-id", "user", "HISTORIC USER INPUT"),
    requestMessage("old-assistant-id", "assistant", _description === "filtered plan" ? "redacted" : plan),
    requestMessage("approval-id", "user", approval),
  ];
  await submitPrompt(fake, "approval-id", FORK_SESSION_ID);
  const parts = await runTurn(model, await offerTurn(fake, records, messages, FORK_SESSION_ID), [
    { role: "assistant", content: [{ type: "text", text: plan }] },
    ...userPrompt(approval),
  ]);
  const log = await readRecords(logPath);
  const prompt = promptRecord(log)?.params.prompt as { type: string; text?: string; resource?: { uri?: string; text?: string } }[];
  const sent = JSON.stringify(prompt);
  expect(prompt.filter((part) => part.type === "text").map((part) => part.text)).toEqual([approval]);
  for (const forbidden of ["PRIVATE REASONING", "PRIVATE TOOL ARGUMENT", "old-user-id", "old-assistant-id", "external-private-id", FORK_SESSION_ID]) {
    expect(sent).not.toContain(forbidden);
  }
  expect(log.some((record) => record.method === "session/resume" && record.params.sessionId === "external-private-id")).toBe(false);
  const resources = prompt.filter((part) => part.type === "resource");
  if (includePlan) {
    expect(sent).not.toContain("HISTORIC USER INPUT");
    expect(textOf(parts)).not.toContain(FRESH_NOTICE);
    expect(textOf(parts)).toContain(PARTIAL_NOTICE);
    expect(resources).toHaveLength(1);
    expect(resources[0]?.resource?.text).toBe(plan);
  } else if (_description === "no embedded context capability") {
    expect(sent).not.toContain("HISTORIC USER INPUT");
    expect(resources).toEqual([]);
    expect(textOf(parts)).toContain(FRESH_NOTICE);
  } else {
    expect(resources).toHaveLength(1);
    expect(resources[0]?.resource?.uri).toBe("openchamber://context/conversation-history.json");
    const history = resources[0]?.resource?.text ?? "";
    expect(history).toContain("HISTORIC USER INPUT");
    if (_description === "filtered plan") {
      expect(history).not.toContain(plan);
      expect(JSON.parse(history).incomplete).toBe(true);
      expect(textOf(parts)).toContain(PARTIAL_NOTICE);
    } else {
      expect(history).toContain(plan);
      expect(textOf(parts)).not.toContain(FRESH_NOTICE);
    }
  }
});

test("input from a turn that failed before the agent was prompted is sent with the next message", async () => {
  const binary: BinaryState = { present: false };
  const { fake, logPath } = await start({ cache: CACHE, binary });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-1");
  const firstTurn = await offerTurn(fake, [{ id: "msg-1", type: "user", text: "first" }], [requestMessage("msg-1", "user", "first")]);
  await expect(runTurn(model, firstTurn, userPrompt("first"))).rejects.toThrow(NOT_FOUND_HINT);
  expect(await promptCount(logPath)).toBe(0);

  binary.present = true;
  await submitPrompt(fake, "msg-2");
  const both = [{ id: "msg-1", type: "user", text: "first" }, { id: "msg-2", type: "user", text: "second" }];
  const secondTurn = await offerTurn(fake, both, [requestMessage("msg-1", "user", "first"), requestMessage("msg-2", "user", "second")]);
  await runTurn(model, secondTurn, userPrompt("second"));
  const records = await readRecords(logPath);
  expect(promptRecords(records)).toHaveLength(1);
  const sent = JSON.stringify(promptRecord(records)?.params);
  expect(sent.indexOf("first")).toBeGreaterThan(-1);
  expect(sent.indexOf("second")).toBeGreaterThan(sent.indexOf("first"));
});

test("a turn that fails before the send boundary leaves its message pending", async () => {
  const { fake } = await start({ cache: CACHE, agentMode: "exit-init" });
  const model = await openModel(fake);
  await expect(runTurn(model, await submit(fake, "hello"), userPrompt("hello"))).rejects.toThrow(EXITED_HINT);
  expect(fake.storage.get(OUTBOX_KEY)).toEqual(["msg-user"]);
});

test("a message whose delivery cannot be recorded is not sent, and the next request sends it", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const turn = await submit(fake, "hello");
  const messages = submittedTurn("hello").messages;
  const records = submittedTurn("hello").records;
  fake.failWrites(OUTBOX_KEY);
  await expect(runTurn(model, turn, userPrompt("hello"))).rejects.toBeInstanceOf(DeliveryNotRecorded);
  expect(await promptCount(logPath)).toBe(0);

  fake.failWrites(undefined);
  const retry = await offerTurn(fake, records, messages);
  expect(textOf(await runTurn(model, retry, userPrompt("hello")))).toContain("echo: hello");
  expect(await promptCount(logPath)).toBe(1);
});

test("an overlapping request that is cancelled leaves its message pending, and a later request sends it", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const records = [{ id: "msg-a", type: "user", text: "A-TEXT" }, { id: "msg-b", type: "user", text: "B-TEXT" }];
  await submitPrompt(fake, "msg-a");
  const turnA = await offerTurn(fake, records.slice(0, 1), [requestMessage("msg-a", "user", "A-TEXT")]);
  await submitPrompt(fake, "msg-b");
  const turnB = await offerTurn(fake, records, [requestMessage("msg-b", "user", "B-TEXT")]);

  let release = (): void => undefined;
  fake.holdWrites(OUTBOX_KEY, new Promise<void>((resolve) => { release = resolve; }));
  const runA = runTurn(model, turnA, userPrompt("A-TEXT"));
  // B's input is taken when its stream is opened; it then waits behind A in the session queue and is cancelled there.
  const controller = new AbortController();
  const bStream = (await model.doStream({ prompt: userPrompt("B-TEXT"), headers: turnB.headers, providerOptions: turnB.providerOptions, abortSignal: controller.signal })).stream;
  const runB = readStream(bStream).catch(() => undefined);
  controller.abort();
  release();
  const replyA = await runA;
  expect(textOf(replyA)).toContain("echo: A-TEXT");
  await runB;
  expect(fake.storage.get(OUTBOX_KEY)).toEqual(["msg-b"]);

  const turnBAgain = await offerTurn(fake, [records[0], storedReply("reply-a", replyA), records[1]], [requestMessage("msg-b", "user", "B-TEXT")]);
  expect(textOf(await runTurn(model, turnBAgain, userPrompt("B-TEXT")))).toContain("echo: B-TEXT");
  const prompts = promptRecords(await readRecords(logPath));
  expect(prompts).toHaveLength(2);
  expect(JSON.stringify(prompts[0]?.params)).not.toContain("B-TEXT");
  expect(JSON.stringify(prompts[1]?.params)).toContain("B-TEXT");
});

test("an outbox that cannot be read sends nothing and says so", async () => {
  const { fake, logPath } = await start({ cache: CACHE, failGetKey: OUTBOX_KEY });
  const model = await openModel(fake);
  const turn = await submit(fake, "hello");
  noticeOnly(await runTurn(model, turn, userPrompt("hello")));
  expect(await promptCount(logPath)).toBe(0);
});

test("a submitted prompt the host rejected has no stored record and is never sent", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-rejected");
  await submitPrompt(fake, "msg-ok");
  const token = await offer(fake, [{ id: "msg-ok", type: "user", text: "OK-TEXT" }], [requestMessage("msg-ok", "user", "OK-TEXT")]);
  expect(textOf(await runTurn(model, await turnFor(fake, token), userPrompt("OK-TEXT")))).toContain("echo: OK-TEXT");
  expect(JSON.stringify(promptRecord(await readRecords(logPath))?.params)).not.toContain("rejected");
});

test("a tool turn reports one provider-executed tool call and its result", async () => {
  const { fake } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const parts = await runTurn(model, await submit(fake, "[tool] open the file"), userPrompt("[tool] open the file"));
  const calls = partsOfType(parts, "tool-call");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ toolName: "antigravity_read", providerExecuted: true });
  expect(JSON.parse(calls[0]!.input)).toEqual({ summary: "/repo/a:2", tool: "read_file", arguments: { path: "/repo/a" } });
  const results = partsOfType(parts, "tool-result");
  expect(results).toHaveLength(1);
  expect(typeof results[0]?.result).toBe("string");
});

test("title and compaction are answered locally and side requests never reach the agent", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const title = await fake.fireSession("title", request([requestMessage("m", "user", "Fix the parser\nwith details")]));
  expect(title.result).toBe("Fix the parser");
  fake.setStoredRecords(SESSION_ID, [{ id: "m", type: "user", text: "Fix the parser" }]);
  const compaction = await fake.fireSession("compaction", { ...request([requestMessage("m", "user", "Fix the parser")]), agent: "build", tools: {} });
  expect(compaction.result?.summary).toContain("User: Fix the parser");
  expect(compaction.result?.metadata).toEqual({ [LOCAL_SUMMARY_KEY]: LOCAL_SUMMARY_VERSION });
  const headers = { [KIND_HEADER]: "title", [SESSION_HEADER]: SESSION_ID };
  await expect(model.doStream({ prompt: userPrompt("summarize"), headers })).rejects.toThrow(REFUSAL_MESSAGE);
  expect(promptRecord(await readRecords(logPath))).toBeUndefined();
});

test("compaction refuses missing or unreadable records and uncovered request messages", async () => {
  const { fake } = await start({ cache: CACHE });
  const model = await openModel(fake);
  const input = (): SessionHookInput<"compaction"> => ({ ...request([requestMessage("m", "user", "visible")]), agent: "build", tools: {} });
  const stream = () => model.doStream({ prompt: userPrompt("summarize"), headers: { [KIND_HEADER]: "compaction", [SESSION_HEADER]: SESSION_ID } });
  const failed = input();
  fake.failContextReads(true);
  await fake.fireSession("compaction", failed);
  expect(failed.result).toBeUndefined();
  await expect(stream()).rejects.toThrow("Antigravity could not read this session, so it was not compacted. Try again.");
  await expect(stream()).rejects.toThrow(REFUSAL_MESSAGE);
  fake.failContextReads(false);
  fake.setStoredRecords(SESSION_ID, { invalid: true });
  const invalid = input();
  await fake.fireSession("compaction", invalid);
  expect(invalid.result).toBeUndefined();
  await expect(stream()).rejects.toThrow("Antigravity could not read this session, so it was not compacted. Try again.");
  fake.setStoredRecords(SESSION_ID, [{ id: "other", type: "user", text: "other" }]);
  const uncovered = input();
  await fake.fireSession("compaction", uncovered);
  expect(uncovered.result).toBeUndefined();
  await expect(stream()).rejects.toThrow("Antigravity cannot compact this session because part of it is only available to another provider. Switch models to compact.");
  await expect(stream()).rejects.toThrow(REFUSAL_MESSAGE);
  const missingAssistant: SessionHookInput<"compaction"> = { ...request([requestMessage("a", "assistant", "reply")]), agent: "build", tools: {} };
  await fake.fireSession("compaction", missingAssistant);
  expect(missingAssistant.result).toBeUndefined();
  fake.setStoredRecords(SESSION_ID, [{ id: "m", type: "user", text: "visible" }]);
  const successful = await fake.fireSession("compaction", input());
  expect(successful.result?.summary).toContain("User: visible");
  await expect(stream()).rejects.toThrow(REFUSAL_MESSAGE);
  fake.failContextReads(true);
  await fake.fireSession("compaction", input());
  fake.emitEvent({ type: "session.deleted", data: { sessionID: SESSION_ID } });
  await idle();
  await expect(stream()).rejects.toThrow(REFUSAL_MESSAGE);
});

test("the title is the first submitted prompt, falling back to OpenCode's wrapper", async () => {
  const { fake } = await start({ cache: CACHE });
  const wrapper: Messages = [{ role: "user", content: [{ type: "text", text: "Here is the first message of the conversation:\n\n<message>\nWrapper text\n</message>\n\nReply with only the title." }] }];
  fake.setStoredRecords(SESSION_ID, [{ id: "msg-first", type: "user", text: "Fix the login bug" }]);
  const title = await fake.fireSession("title", request(wrapper));
  expect(title.result).toBe("Fix the login bug");
  fake.failContextReads(true);
  const fallback = await fake.fireSession("title", request(wrapper));
  expect(fallback.result).toBe("Wrapper text");
});

test("a removed provider connection does not interrupt new CLI conversations on every model refresh", async () => {
  const { fake, logPath } = await start({ cache: CACHE, removedConnection: true });
  const model = await openModel(fake);
  await waitFor(() => fake.storage.has("conversationGeneration"), "the old account to be retired");
  const first = await runTurn(model, await submit(fake, "first"), userPrompt("first"));
  await submitPrompt(fake, "next");
  const records = [...submittedTurn("first").records, storedReply("reply", first), { type: "user", id: "next", text: "second" }];
  await runTurn(model, await offerTurn(fake, records, [requestMessage("next", "user", "second")]), userPrompt("second"));
  const prompts = promptRecords(await readRecords(logPath));
  expect(prompts).toHaveLength(2);
  expect(prompts[1]?.params.sessionId).toBe(prompts[0]?.params.sessionId);
});

test("a stalled deletion does not delay another session's move", async () => {
  const { fake } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await runTurn(model, await submit(fake, "first"), userPrompt("first"));
  let release!: () => void;
  fake.holdRemoves("conversation:blocked", new Promise<void>(resolve => { release = resolve; }));
  try {
    fake.emitEvent({ type: "session.deleted", data: { sessionID: "blocked" } });
    fake.emitEvent({ type: "session.moved", data: { sessionID: SESSION_ID, location: { directory: join(dir, "other") } } });
    await waitFor(() => !fake.storage.has(CONVERSATION_KEY), "another session to retire");
  } finally {
    release();
  }
});

test("moving away and back without sending in between retires the original conversation", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await runTurn(model, await submit(fake, "first"), userPrompt("first"));
  expect(fake.subscriptions).toContain("session.deleted,session.moved");
  fake.emitEvent({ type: "session.moved", data: { sessionID: SESSION_ID, location: { directory: join(dir, "other") } } });
  await waitFor(() => !fake.storage.has(CONVERSATION_KEY), "the previous binding to be retired");
  fake.emitEvent({ type: "session.moved", data: { sessionID: SESSION_ID, location: { directory: dir } } });
  await runTurn(model, await submit(fake, "second"), userPrompt("second"));
  const prompts = promptRecords(await readRecords(logPath));
  expect(prompts).toHaveLength(2);
  expect(prompts[1]?.params.sessionId).not.toBe(prompts[0]?.params.sessionId);
});

test("deleting a session closes its agent conversation and forgets it", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await runTurn(model, await submit(fake, "hello"), userPrompt("hello"));
  expect(fake.storage.has(CONVERSATION_KEY)).toBe(true);
  fake.emitEvent({ type: "session.deleted", data: { sessionID: SESSION_ID } });
  await waitFor(() => !fake.storage.has(CONVERSATION_KEY), "the conversation to be forgotten");
  const records = await readRecords(logPath);
  const prompt = promptRecord(records);
  const closes = records.filter((record) => record.method === "session/close");
  expect(closes.map((record) => record.params.sessionId)).toEqual([prompt?.params.sessionId]);
});

test("registers the page transform regardless of provider ownership", async () => {
  for (const foreignProvider of [false, true]) {
    const { fake } = await start({ foreignProvider });
    expect(fake.registrations).toContain("tool");
    const tool: { execute(input: unknown, context: { bridged?: boolean }): Promise<unknown> } = { execute: async () => "original" };
    fake.runToolTransform({ update: (_id, update) => update(tool) });
    expect(await tool.execute({ awaitAnswer: true }, { bridged: true })).toMatchObject({ metadata: { openchamber: { ok: false } } });
  }
});

test("cleanup disposes every registration once and is safe to call twice", async () => {
  const { fake, cleanup } = await start({ cache: CACHE });
  expect(fake.registrations).toHaveLength(15);
  await cleanup?.();
  expect([...fake.disposed].sort()).toEqual([...fake.registrations].sort());
  await cleanup?.();
  expect(fake.disposed).toHaveLength(15);
});

test("a registration that fails during setup disposes the earlier ones and rejects setup", async () => {
  const fake = createFakeContext({ directory: dir, rejectRegistration: "session:retry" });
  const plugin = createPlugin(runtimeFor({}, join(dir, "agent.log"), join(dir, "sessions.json"), []));
  await expect(plugin.setup(fake.context)).rejects.toThrow("The session:retry registration failed");
  expect(fake.registrations).toHaveLength(14);
  expect([...fake.disposed].sort()).toEqual([...fake.registrations].sort());
});

test("failed setup closes the provider connection before disposing registrations", async () => {
  const fake = createFakeContext({
    directory: dir,
    seed: { models: CACHE_STORED },
    rejectRegistration: "session:retry",
    onDispose: (name) => { if (name === "integration") fake.runTransform(); },
  });
  const plugin = createPlugin(runtimeFor({}, join(dir, "agent.log"), join(dir, "sessions.json"), []));
  await expect(plugin.setup(fake.context)).rejects.toThrow("The session:retry registration failed");
  await idle();
  expect(fake.integration.reloadCalls).toBe(0);
  expect(fake.integration.connectCalls).toHaveLength(0);
});

test.skipIf(process.platform === "win32")("cleanup stops the agent process started by discovery", async () => {
  const { fake, logPath, cleanup } = await start();
  fake.runTransform();
  await waitFor(() => fake.reloadCount() === 1, "the discovered model list");
  const pid = startupPid(await readRecords(logPath));
  expect(isAlive(pid)).toBe(true);
  await cleanup?.();
  await waitFor(() => !isAlive(pid), "the agent process to exit");
});

test.skipIf(process.platform === "win32")("cleanup closes the agent even when a deleted session's removal never settles", async () => {
  const { fake, logPath, cleanup } = await start({ cache: CACHE, hangRemoveKey: CONVERSATION_KEY });
  const model = await openModel(fake);
  await runTurn(model, await submit(fake, "hello"), userPrompt("hello"));
  const pid = startupPid(await readRecords(logPath));
  fake.emitEvent({ type: "session.deleted", data: { sessionID: SESSION_ID } });
  await idle();
  await cleanup?.();
  await waitFor(() => !isAlive(pid), "the agent process to exit");
});

const OTHER_MODEL = { id: "other-model", providerID: "other" };

test.each(["context", "compaction", "generate", "title"] as const)("%s converts fork-hosted tools by origin and leaves native and other providers' tools intact", async (kind) => {
  const { fake } = await start({ cache: CACHE });
  const names = ["shell", "read", "subagent", "openchamber_render", "execute"];
  const hosted = names.flatMap((name) => [
    { type: "tool-call", id: name, name, input: { query: "fixture" }, providerExecuted: true },
    { type: "tool-result", id: name, name, result: { type: "text", value: "done" }, providerExecuted: true },
  ]);
  const local = { type: "tool-call", id: "local", name: "shell", input: {} };
  const messages: Messages = [
    { role: "assistant", id: "fork", content: [...hosted, local] },
    { role: "tool", content: [{ type: "tool-result", id: "local", name: "shell", result: { type: "text", value: "native" } }] },
    { role: "assistant", id: "foreign", content: hosted },
  ];
  fake.setStoredRecords(SESSION_ID, { data: [
    { type: "assistant", id: "fork", model: MODEL_REF, metadata: { acpBackend: "antigravity" } },
    { type: "assistant", id: "foreign", model: OTHER_MODEL },
  ] });
  const input = { ...request(messages), model: { providerID: "anthropic", id: "claude" }, agent: "build", tools: {} };
  const output = await fake.fireSession(kind, input);
  expect(output.messages[0]?.content).toEqual([
    ...names.map((name) => ({ type: "text", text: `Antigravity tool ${name} ({"query":"fixture"}) result:\ndone` })),
    local,
  ]);
  expect(output.messages.slice(1)).toEqual(messages.slice(1));
  expect((await fake.fireSession(kind, { ...input, messages, model: MODEL_REF })).messages).toBe(messages);
});

test.each(["context", "compaction", "generate", "title"] as const)("%s rewrites hosted runs for other providers even without ownership", async (kind) => {
  const { fake } = await start({ cache: CACHE, foreignProvider: true });
  const messages: Messages = [{ role: "assistant", content: [
    { type: "tool-call", id: "1", name: "antigravity_read", input: {}, providerExecuted: true },
    { type: "tool-result", id: "1", name: "antigravity_read", result: { type: "text", value: "done" }, providerExecuted: true },
  ] }];
  const input = { ...request(messages), model: OTHER_MODEL, agent: "build", tools: {} };
  const other = await fake.fireSession(kind, input);
  expect(other.messages[0]?.content).toEqual([{ type: "text", text: "Antigravity tool antigravity_read result:\ndone" }]);
  const own = await fake.fireSession(kind, { ...request(messages), agent: "build", tools: {} });
  expect(own.messages).toBe(messages);
});

// A request that another provider serves, as the host reports it to unscoped `model.request` hooks.
async function servedElsewhere(fake: FakeContext, kind: "primary" | "title", sessionID: string = SESSION_ID): Promise<void> {
  await fake.fireSession("model.request", { sessionID, agent: "build", model: OTHER_MODEL, kind, headers: {} });
}

const TWO_RECORDS = [{ id: "msg-a", type: "user", text: "A-TEXT" }, { id: "msg-b", type: "user", text: "B-TEXT" }];
const TWO_MESSAGES: Messages = [requestMessage("msg-a", "user", "A-TEXT"), requestMessage("msg-b", "user", "B-TEXT")];

test("a stored finish marker anchors just the intervening provider turn across restart", async () => {
  const first = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(first.fake);
  await submitPrompt(first.fake, "msg-a");
  const initial = await offerTurn(first.fake, TWO_RECORDS.slice(0, 1), TWO_MESSAGES.slice(0, 1));
  const parts = await runTurn(model, initial, userPrompt("A-TEXT"));
  const finish = parts.find(part => part.type === "finish");
  expect(finish?.providerMetadata?.antigravity?.turnMarker).toBeString();
  await first.cleanup?.();
  const { fake, logPath } = await start({ cache: CACHE, carry: first.fake, existingConnection: true, agentMode: "embedded-context" });
  const restarted = await openModel(fake);
  const reply = (id: string, text: string) => ({ id, type: "assistant", finish: "stop", content: [{ type: "text", text }] });
  const records = [
    TWO_RECORDS[0],
    storedReply("msg-aa", parts),
    TWO_RECORDS[1],
    { ...reply("msg-bb", "changed decision"), model: OTHER_MODEL },
    { id: "msg-c", type: "user", text: "continue" },
  ];
  const messages: Messages = [
    requestMessage("msg-a", "user", "A-TEXT"), requestMessage("msg-aa", "assistant", textOf(parts)),
    requestMessage("msg-b", "user", "B-TEXT"), requestMessage("msg-bb", "assistant", "changed decision"),
    requestMessage("msg-c", "user", "continue"),
  ];
  await submitPrompt(fake, "msg-c");
  const resumed = await runTurn(restarted, await offerTurn(fake, records, messages), userPrompt("continue"));
  const sent = JSON.stringify(promptRecords(await readRecords(logPath)).at(-1)?.params.prompt);
  expect(sent).toContain("changed decision");
  expect(sent).toContain("B-TEXT");
  expect(sent).not.toContain("A-TEXT");
  const again = [
    ...records, storedReply("msg-cc", resumed), { id: "msg-d", type: "user", text: "new correction" },
    { ...reply("msg-dd", "latest decision"), model: OTHER_MODEL }, { id: "msg-e", type: "user", text: "continue again" },
  ];
  await submitPrompt(fake, "msg-e");
  const next = await offerTurn(fake, again, [
    ...messages, requestMessage("msg-cc", "assistant", textOf(resumed)), requestMessage("msg-d", "user", "new correction"),
    requestMessage("msg-dd", "assistant", "latest decision"), requestMessage("msg-e", "user", "continue again"),
  ]);
  await runTurn(restarted, next, userPrompt("continue again"));
  const last = JSON.stringify(promptRecords(await readRecords(logPath)).at(-1)?.params.prompt);
  expect(last).toContain("latest decision");
  expect(last).not.toContain("changed decision");
});

test("a compacted first request warns and does not send recent text", async () => {
  const { fake, logPath } = await start({ cache: CACHE, agentMode: "embedded-context" });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-b");
  const compacted = { id: "summary", type: "compaction", status: "completed", metadata: { recent: "private tool arguments" } };
  const turn = await offerTurn(fake, [compacted, TWO_RECORDS[1]], [
    requestMessage("summary", "user", "private tool arguments"), TWO_MESSAGES[1]!,
  ]);
  const parts = await runTurn(model, turn, userPrompt("B-TEXT"));
  expect(textOf(parts)).toStartWith(FRESH_NOTICE);
  expect(await promptCount(logPath)).toBe(1);
  expect(JSON.stringify(promptRecord(await readRecords(logPath))?.params)).not.toContain("private tool arguments");
});

test.each([true, false])("first use after another provider, embedded context: %s", async supported => {
  const { fake, logPath } = await start({ cache: CACHE, ...(supported ? { agentMode: "embedded-context" } : {}) });
  const model = await openModel(fake);
  const prior = { id: "reply", type: "assistant", model: OTHER_MODEL, finish: "stop", content: [{ type: "text", text: "prior answer" }] };
  await submitPrompt(fake, "msg-b");
  const turn = await offerTurn(fake, [TWO_RECORDS[0], prior, TWO_RECORDS[1]], [
    TWO_MESSAGES[0]!, requestMessage("reply", "assistant", "prior answer"), TWO_MESSAGES[1]!,
  ]);
  const run = runTurn(model, turn, userPrompt("B-TEXT"));
  if (supported) {
    await run;
    expect(JSON.stringify(promptRecord(await readRecords(logPath))?.params.prompt)).toContain("prior answer");
  } else {
    const parts = await run;
    const prompts = promptRecords(await readRecords(logPath));
    expect(prompts).toHaveLength(1);
    const prompt = prompts[0]?.params.prompt as { type: string }[];
    expect(prompt.filter(part => part.type === "resource")).toEqual([]);
    expect(JSON.stringify(prompt)).not.toContain("prior answer");
    expect(textOf(parts)).toContain(FRESH_NOTICE);
    expect(fake.storage.get(OUTBOX_KEY)).not.toContain("msg-b");
  }
});

test("a prompt answered by another provider is not sent after the switch to Antigravity", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-a");
  await servedElsewhere(fake, "primary");
  await submitPrompt(fake, "msg-b");
  await runTurn(model, await offerTurn(fake, TWO_RECORDS, TWO_MESSAGES), userPrompt("b"));
  const sent = JSON.stringify(promptRecord(await readRecords(logPath))?.params);
  expect(sent).toContain("B-TEXT");
  expect(sent).not.toContain("A-TEXT");
});

test("a title request of another provider keeps the notes", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-a");
  await servedElsewhere(fake, "title");
  await submitPrompt(fake, "msg-b");
  await runTurn(model, await offerTurn(fake, TWO_RECORDS, TWO_MESSAGES), userPrompt("both"));
  const sent = JSON.stringify(promptRecord(await readRecords(logPath))?.params);
  expect(sent).toContain("A-TEXT");
  expect(sent).toContain("B-TEXT");
});

test("this provider's own primary request keeps the notes", async () => {
  const { fake, logPath } = await start({ cache: CACHE });
  const model = await openModel(fake);
  await submitPrompt(fake, "msg-a");
  await primaryHeaders(fake);
  await runTurn(model, await offerTurn(fake, TWO_RECORDS, [requestMessage("msg-a", "user", "A-TEXT")]), userPrompt("a"));
  expect(JSON.stringify(promptRecord(await readRecords(logPath))?.params)).toContain("A-TEXT");
});

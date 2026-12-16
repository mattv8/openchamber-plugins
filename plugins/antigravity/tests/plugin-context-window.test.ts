import { afterEach, beforeEach, expect, test } from "bun:test";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { PROVIDER_ID, SDK_PACKAGE } from "../src/plugin/catalog.js";
import { INPUT_OPTION, SESSION_HEADER } from "../src/plugin/language-model.js";
import { createPlugin } from "../src/plugin/setup.js";
import { createFakeContext, type FakeContext, type FakeContextOptions } from "./support/fake-context.js";

const binary = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));
const modelID = "gemini-4-neon";
const modelRef = { id: modelID, providerID: PROVIDER_ID };
const models = [
  { slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { slug: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { slug: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
  { slug: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
];
const cleanups: (() => Promise<void> | void)[] = [];
const connections: NonNullable<FakeContextOptions["sharedConnections"]> = [];
beforeEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("openchamber.antigravity.provider-connection"));
  connections.length = 0;
});
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const WAIT_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 5;

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => { setTimeout(resolve, POLL_INTERVAL_MS); });
  }
}

async function start(windows: Record<string, number> = {}, sharedStorage?: NonNullable<FakeContextOptions["sharedStorage"]>, selectedModel = modelID) {
  const fake = createFakeContext({ directory: tmpdir(), seed: { models, contextWindows: windows }, ...(sharedStorage ? { sharedStorage, sharedConnections: connections } : {}), replayOnReload: true });
  const warnings: string[] = [];
  const cleanup = await createPlugin({
    env: { PATH: process.env.PATH, OPENCODE_ANTIGRAVITY_PATH: binary }, platform: process.platform,
    homedir: tmpdir(), isFile: (path) => path === binary, warn: (message) => { warnings.push(message); },
  }).setup(fake.context);
  if (cleanup) cleanups.push(cleanup);
  const offered = fake.runTransform()[0]!;
  const input = await fake.fireAiSdk({ model: offered.models[0]!, package: SDK_PACKAGE, options: {} });
  const model = input.sdk?.languageModel(selectedModel);
  if (!model) throw new Error("Missing language model");
  return { fake, model, warnings };
}

let messageNumber = 0;
async function turn(fake: FakeContext, model: LanguageModelV3, text: string, sessionID = "session", beforeStream?: () => void) {
  const id = `message-${++messageNumber}`;
  const messages = [{ id, role: "user" as const, content: [{ type: "text", text }] }];
  const prior = await fake.context.session.context({ sessionID });
  const records = [...(Array.isArray(prior) ? prior : []), { id, type: "user", text }];
  fake.setStoredRecords(sessionID, records);
  await fake.fireSession("prompt", { sessionID, messageID: id });
  const context = await fake.fireSession("context", { sessionID, model: modelRef, system: [], messages, options: {}, agent: "build", tools: {} });
  const headers = await fake.fireSession("model.request", { sessionID, model: modelRef, agent: "build", kind: "primary", headers: { [SESSION_HEADER]: sessionID } });
  const token = context.options[INPUT_OPTION];
  if (typeof token !== "string") throw new Error("Missing input token");
  beforeStream?.();
  const { stream } = await model.doStream({
    headers: headers.headers, providerOptions: { [PROVIDER_ID]: { [INPUT_OPTION]: token } },
    prompt: [{ role: "user", content: [{ type: "text", text }] }],
  });
  const parts = [];
  for await (const part of stream) parts.push(part);
  const finish = parts.find((part) => part.type === "finish");
  if (!finish) throw new Error("Missing finish");
  const reply = parts.flatMap(part => part.type === "text-delta" ? [part.delta] : []).join("");
  fake.setStoredRecords(sessionID, [...records, {
    id: `reply-${id}`, type: "assistant", model: modelRef, finish: "stop", native: finish.providerMetadata?.antigravity,
    content: [{ type: "text", text: reply }],
  }]);
  return finish.usage.inputTokens.total;
}

function storedWindows(fake: FakeContext): Record<string, number> {
  return (fake.storage.get("contextWindows") ?? {}) as Record<string, number>;
}

test("learns, stores and offers the reported window and carries the capped reading", async () => {
  const { fake, model } = await start();
  expect(await turn(fake, model, "[usage:990000/1000000]")).toBe(739_993);
  await waitFor(() => storedWindows(fake)[modelID] === 1_000_000, "the stored window");
  expect(storedWindows(fake)).toEqual({ [modelID]: 1_000_000 });
  expect(fake.runTransform()[0]?.models[0]?.limit.context).toBe(1_000_000);
  expect(await turn(fake, model, "[no-usage]")).toBe(739_993);
});

test("a first turn reporting the offered default stores it without a reload", async () => {
  const { fake, model } = await start();
  expect(await turn(fake, model, "[usage:5000/1000000]")).toBe(5000);
  await waitFor(() => storedWindows(fake)[modelID] === 1_000_000, "the stored window");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fake.reloadCount()).toBe(0);
});

test("a first turn reporting a different window stores it and reloads exactly once", async () => {
  const { fake, model } = await start();
  expect(await turn(fake, model, "[usage:5000/1048576]")).toBe(5000);
  await waitFor(() => fake.reloadCount() === 1, "the reload after the new window");
  expect(storedWindows(fake)).toEqual({ [modelID]: 1_048_576 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fake.reloadCount()).toBe(1);
  expect(fake.runTransform()[0]?.models[0]?.limit.context).toBe(1_048_576);
});

test("a model the last offer did not include stores its window without a reload", async () => {
  const { fake, model } = await start({}, undefined, "unoffered-model");
  expect(await turn(fake, model, "[usage:5000/1048576]", "session", undefined)).toBe(5000);
  await waitFor(() => storedWindows(fake)["unoffered-model"] === 1_048_576, "the stored window");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(fake.reloadCount()).toBe(0);
});

test("a turn finishes even when storage never settles the window write", async () => {
  const { fake, model } = await start();
  let release!: () => void;
  fake.holdWrites("contextWindows", new Promise<void>((resolve) => { release = resolve; }));
  expect(await turn(fake, model, "[usage:5000/1048576]")).toBe(5000);
  await waitFor(() => fake.reloadCount() === 1, "reload during the stalled write");
  release();
  await waitFor(() => storedWindows(fake)[modelID] === 1_048_576, "released write");
});

test("offers stored windows and caps to the smallest offered model", async () => {
  const { fake, model } = await start({ [modelID]: 1_048_576, "claude-sonnet-5-5": 100_000 });
  expect(fake.runTransform()[0]?.models[0]?.limit.context).toBe(1_048_576);
  expect(await turn(fake, model, "[usage:990000/1048576]")).toBe(19_993);
});

test("a first turn without usage is measured and deletion forgets the previous reading", async () => {
  const { fake, model } = await start();
  expect(await turn(fake, model, "[no-usage]")).toBe(1);
  expect(await turn(fake, model, "[usage:5000/1000000]")).toBe(5000);
  fake.emitEvent({ type: "session.deleted", data: { sessionID: "session" } });
  fake.setStoredRecords("session", []);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(await turn(fake, model, "[no-usage]")).toBe(1);
});

test("storage failure warns but does not fail the turn", async () => {
  const { fake, model, warnings } = await start();
  fake.failWrites("contextWindows");
  expect(await turn(fake, model, "[usage:5000/1048576]")).toBe(5000);
  await waitFor(() => warnings.length === 1, "the storage warning");
  expect(warnings[0]).toContain("Could not save the Antigravity context windows.");
  expect(fake.reloadCount()).toBe(1);
  expect(fake.reloadOffers()[0]?.models[0]?.limit.context).toBe(1_048_576);
});

test("reload failure warns independently of saving", async () => {
  const { fake, model, warnings } = await start();
  fake.failReloads(true);
  expect(await turn(fake, model, "[usage:5000/1048576]")).toBe(5000);
  await waitFor(() => warnings.length === 1 && storedWindows(fake)[modelID] === 1_048_576, "reload warning and save");
  expect(warnings[0]).toContain("Could not reload the Antigravity provider.");
});

test("shared storage merges windows learned by overlapping instances", async () => {
  const storage: NonNullable<FakeContextOptions["sharedStorage"]> = new Map();
  storage.set("models", models);
  storage.set("contextWindows", {});
  const first = await start({}, storage);
  const second = await start({}, storage, "claude-sonnet-5-5");
  let release!: () => void;
  first.fake.holdWrites("contextWindows", new Promise<void>((resolve) => { release = resolve; }));
  expect(await turn(first.fake, first.model, "[usage:5000/1048576]", "first")).toBe(5000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(await turn(second.fake, second.model, "[usage:5000/900000]", "second")).toBe(5000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await waitFor(() => Object.keys(storedWindows(first.fake)).length === 2, "both stored windows");
  expect(storedWindows(first.fake)).toEqual({ [modelID]: 1_048_576, "claude-sonnet-5-5": 900_000 });
});

test("offer failure warns without disabling the registration", async () => {
  const { fake, warnings } = await start();
  fake.failOffers(true);
  expect(fake.runTransform()).toEqual([]);
  expect(warnings[0]).toContain("Could not offer the Antigravity provider.");
  fake.failOffers(false);
  expect(fake.runTransform()).toHaveLength(1);
});

test("an unowned provider does not learn from a turn already prepared", async () => {
  const { fake, model } = await start();
  expect(await turn(fake, model, "[usage:5000/1048576]", "other", () => { fake.runTransform(true); })).toBe(5000);
  expect(fake.storage.get("contextWindows")).toEqual({});
  expect(fake.reloadCount()).toBe(0);
});

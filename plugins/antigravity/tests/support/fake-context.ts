import type { ModelInfo, PluginContext, ProviderEditor, ProviderInfo, Registration } from "../../src/plugin/host.js";
import { PROVIDER_ID } from "../../src/plugin/catalog.js";

type StorageValue = Parameters<PluginContext["storage"]["set"]>[1];
type ProviderAdd = Parameters<ProviderEditor["add"]>[0];
type TransformCallback = Parameters<PluginContext["provider"]["transform"]>[0];
type AiSdkCallback = Parameters<PluginContext["aisdk"]["hook"]>[1];
type AiSdkInput = Parameters<AiSdkCallback>[0];

// Mirrors the host's session hook inputs. The context object below must satisfy PluginContext, so drift fails to compile.
type ModelRef = { readonly id: string; readonly providerID: string };
type Message = { readonly id?: string; readonly role: "system" | "user" | "assistant" | "tool"; readonly content: readonly { readonly type: string; readonly text?: string }[]; readonly metadata?: Record<string, unknown> };
interface SessionRequest {
  readonly sessionID: string;
  readonly model: ModelRef;
  system: { type: "text"; text: string; metadata?: Record<string, unknown> }[];
  messages: Message[];
  options: Record<string, unknown>;
}
interface SessionHookInputs {
  prompt: { readonly sessionID: string; readonly messageID: string };
  "model.request": { readonly sessionID: string; readonly agent: string; readonly model: ModelRef; readonly kind: "primary" | "title" | "compaction" | "generate"; baseURL?: string; headers: Record<string, string> };
  title: SessionRequest & { result?: string };
  context: SessionRequest & { readonly agent: string; tools: Record<string, { description: string; input: unknown }> };
  compaction: SessionRequest & {
    readonly agent: string;
    tools: Record<string, { description: string; input: unknown }>;
    result?: { summary: string; native?: unknown; metadata?: Record<string, unknown>; tokens?: unknown };
  };
  retry: { readonly sessionID: string; readonly agent: string; readonly model: ModelRef; readonly error: unknown; readonly attempt: number; decision: { retry: false } | { retry: true; delay: number } };
}
export type SessionHookName = keyof SessionHookInputs;
export type SessionHookInput<Name extends SessionHookName> = SessionHookInputs[Name];
type SessionHookCallback<Name extends SessionHookName> = (input: SessionHookInputs[Name]) => Promise<void> | void;
/** A registered session hook. A scoped hook runs only for requests of its provider, as the host does. */
interface SessionHandler {
  readonly scope: string | undefined;
  readonly invoke: (input: unknown) => Promise<void> | void;
}

// The host's `model` field names the provider of a request; hooks without a model (such as `prompt`) have none.
function providerOf(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || !("model" in input)) return undefined;
  const { model } = input;
  if (typeof model !== "object" || model === null || !("providerID" in model)) return undefined;
  return typeof model.providerID === "string" ? model.providerID : undefined;
}

export interface EventInput { readonly type: string; readonly data: unknown }

export interface FakeContext {
  readonly context: PluginContext;
  readonly storage: ReadonlyMap<string, StorageValue>;
  /** Names of every registration created, including the provider transform. */
  readonly registrations: readonly string[];
  /** Names of every registration disposed, in order. */
  readonly disposed: readonly string[];
  /** Event types requested by each `event.subscribe` call. */
  readonly subscriptions: readonly string[];
  readonly permission: PluginContext["permission"];
  reloadCount(): number;
  reloadOffers(): ProviderAdd[];
  failReloads(fail: boolean): void;
  failOffers(fail: boolean): void;
  /** Runs the provider transform as the host does when it builds its catalog, after setup; returns the records it added. */
  runTransform(foreignRecord?: boolean): ProviderAdd[];
  fireAiSdk(input: AiSdkInput): Promise<AiSdkInput>;
  fireSession<Name extends SessionHookName>(name: Name, input: SessionHookInput<Name>): Promise<SessionHookInput<Name>>;
  emitEvent(event: EventInput): void;
  /** The stored records `session.context` returns for the session. */
  setStoredRecords(sessionID: string, records: unknown): void;
  /** Makes every `session.context` read throw. */
  failContextReads(fail: boolean): void;
  /** Writes to this key reject; `undefined` clears the fault. */
  failWrites(key: string | undefined): void;
  /** Writes to this key wait for `until` before they land. */
  holdWrites(key: string, until: Promise<void>): void;
}

export interface FakeContextOptions {
  readonly directory: string;
  readonly workspaceID?: string;
  readonly seed?: Readonly<Record<string, StorageValue>>;
  readonly sharedStorage?: Map<string, StorageValue>;
  readonly replayOnReload?: boolean;
  /** The registration with this name rejects, named like `session:retry` or `transform`. */
  readonly rejectRegistration?: string;
  /** `storage.remove` for this key never settles. */
  readonly hangRemoveKey?: string;
  /** `storage.get` for this key rejects. */
  readonly failGetKey?: string;
}

const FOREIGN_PROVIDER: ProviderInfo = { id: PROVIDER_ID, name: "Another provider", activation: "auto", package: "another-package" };

function createEditor(foreignRecord: boolean, added: ProviderAdd[]): ProviderEditor {
  return {
    get: (providerID) => (foreignRecord && providerID === PROVIDER_ID
      ? { provider: FOREIGN_PROVIDER, models: new Map<string, ModelInfo>() }
      : undefined),
    add: (input) => { added.push(input); },
    remove: () => {},
    models: { set: () => {} },
  };
}

function createEventFeed() {
  const queued: EventInput[] = [];
  const waiting: ((result: IteratorResult<EventInput>) => void)[] = [];
  let ended = false;
  const iterator: AsyncIterator<EventInput> = {
    next: () => {
      const event = queued.shift();
      if (event) return Promise.resolve({ done: false, value: event });
      if (ended) return Promise.resolve({ done: true, value: undefined });
      return new Promise((resolve) => { waiting.push(resolve); });
    },
    return: () => {
      ended = true;
      for (const resolve of waiting.splice(0)) resolve({ done: true, value: undefined });
      return Promise.resolve({ done: true, value: undefined });
    },
  };
  return {
    iterable: { [Symbol.asyncIterator]: () => iterator },
    push(event: EventInput) {
      const resolve = waiting.shift();
      if (resolve) resolve({ done: false, value: event });
      else queued.push(event);
    },
  };
}

export function createFakeContext(options: FakeContextOptions): FakeContext {
  const storage = options.sharedStorage ?? new Map<string, StorageValue>(Object.entries(options.seed ?? {}));
  const registrations: string[] = [];
  const disposed: string[] = [];
  const subscriptions: string[] = [];
  const events = createEventFeed();
  const sessionHandlers = new Map<string, SessionHandler[]>();
  const storedRecords = new Map<string, unknown>();
  let transformCallback: TransformCallback | undefined;
  let aiSdkCallback: AiSdkCallback | undefined;
  let reloads = 0;
  let lastReloadOffers: ProviderAdd[] = [];
  let reloadsFail = false;
  let offersFail = false;
  let contextReadsFail = false;
  let failedWriteKey: string | undefined;
  const heldWrites = new Map<string, Promise<void>>();

  const register = (name: string): Registration => {
    if (name === options.rejectRegistration) throw new Error(`The ${name} registration failed`);
    registrations.push(name);
    return { dispose: async () => { disposed.push(name); } };
  };

  const permission: PluginContext["permission"] = {
    assert: async () => {},
    list: async () => [],
    reply: async () => {},
  };

  const context: PluginContext = {
    location: options.workspaceID === undefined
      ? { directory: options.directory }
      : { directory: options.directory, workspaceID: options.workspaceID },
    provider: {
      transform: async (callback: TransformCallback) => {
        transformCallback = callback;
        return register("transform");
      },
      reload: async () => {
        reloads += 1;
        if (reloadsFail) throw new Error("The reload failed.");
        if (options.replayOnReload) {
          lastReloadOffers = [];
          transformCallback?.(createEditor(false, lastReloadOffers));
        }
      },
    },
    aisdk: {
      hook: async (_name, callback) => {
        aiSdkCallback = callback;
        return register("aisdk");
      },
    },
    session: {
      hook: async <Name extends SessionHookName>(name: Name, callback: SessionHookCallback<Name>, options?: { readonly providerID?: string }) => {
        // A callback for one hook name takes that name's input; fireSession passes each hook the input of its request.
        const invoke = callback as (input: unknown) => Promise<void> | void;
        sessionHandlers.set(name, [...(sessionHandlers.get(name) ?? []), { scope: options?.providerID, invoke }]);
        return register(`session:${name}`);
      },
      context: async ({ sessionID }) => {
        if (contextReadsFail) throw new Error("The session records cannot be read.");
        return storedRecords.get(sessionID) ?? [];
      },
    },
    permission,
    storage: {
      get: async (key) => {
        if (key === options.failGetKey) throw new Error("The storage read failed.");
        return storage.get(key);
      },
      set: async (key, value) => {
        const hold = heldWrites.get(key);
        if (hold) await hold;
        if (key === failedWriteKey) throw new Error("The storage write failed.");
        storage.set(key, value);
      },
      remove: async (key) => {
        if (key === options.hangRemoveKey) return new Promise<void>(() => {});
        storage.delete(key);
      },
    },
    event: {
      subscribe: (subscribeOptions) => {
        subscriptions.push((subscribeOptions?.types ?? []).join(","));
        return events.iterable;
      },
    },
  };

  return {
    context,
    storage,
    registrations,
    disposed,
    subscriptions,
    permission,
    reloadCount: () => reloads,
    reloadOffers: () => lastReloadOffers,
    failReloads(fail) { reloadsFail = fail; },
    failOffers(fail) { offersFail = fail; },
    runTransform(foreignRecord = false) {
      if (!transformCallback) throw new Error("The plugin did not register a provider transform");
      const added: ProviderAdd[] = [];
      const editor = createEditor(foreignRecord, added);
      transformCallback(offersFail ? { ...editor, add: () => { throw new Error("The offer failed."); } } : editor);
      return added;
    },
    async fireAiSdk(input) {
      if (!aiSdkCallback) throw new Error("The plugin did not register the aisdk hook");
      await aiSdkCallback(input);
      return input;
    },
    async fireSession(name, input) {
      const handlers = sessionHandlers.get(name) ?? [];
      if (handlers.length === 0) throw new Error(`The plugin did not register the ${name} hook`);
      for (const handler of handlers) {
        if (handler.scope === undefined || handler.scope === providerOf(input)) await handler.invoke(input);
      }
      return input;
    },
    emitEvent: (event) => { events.push(event); },
    setStoredRecords(sessionID, records) { storedRecords.set(sessionID, records); },
    failContextReads(fail) { contextReadsFail = fail; },
    failWrites(key) { failedWriteKey = key; },
    holdWrites(key, until) { heldWrites.set(key, until); },
  };
}

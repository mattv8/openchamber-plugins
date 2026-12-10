import type { ConnectionInfo, ConnectionStatus, IntegrationEditor, Message, ModelInfo, PluginContext, ProviderEditor, ProviderInfo, Registration, ToolEditor } from "../../src/plugin/host.js";
import { PROVIDER_ID } from "../../src/plugin/catalog.js";

type StorageValue = Parameters<PluginContext["storage"]["set"]>[1];
type ProviderAdd = Parameters<ProviderEditor["add"]>[0];
type TransformCallback = Parameters<PluginContext["provider"]["transform"]>[0];
type AiSdkCallback = Parameters<PluginContext["aisdk"]["hook"]>[1];
type AiSdkInput = Parameters<AiSdkCallback>[0];

// Mirrors the host's session hook inputs. The context object below must satisfy PluginContext, so drift fails to compile.
type ModelRef = { readonly id: string; readonly providerID: string };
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
  generate: SessionRequest & { readonly agent: string; tools: Record<string, { description: string; input: unknown }> };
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
  readonly integration: FakeIntegration;
  reloadCount(): number;
  reloadOffers(): ProviderAdd[];
  failReloads(fail: boolean): void;
  failOffers(fail: boolean): void;
  /** Runs the provider transform as the host does when it builds its catalog, after setup; returns the records it added. */
  runTransform(foreignRecord?: boolean): ProviderAdd[];
  runToolTransform(editor: ToolEditor): void;
  fireAiSdk(input: AiSdkInput): Promise<AiSdkInput>;
  fireSession<Name extends SessionHookName>(name: Name, input: SessionHookInput<Name>): Promise<SessionHookInput<Name>>;
  emitEvent(event: EventInput): void;
  /** The stored records `session.context` returns for the session. */
  setStoredRecords(sessionID: string, records: unknown): void;
  /** Makes every `session.context` read throw. */
  failContextReads(fail: boolean): void;
  /** Writes to this key reject; `undefined` clears the fault. */
  failWrites(key: string | undefined): void;
  failReads(key: string | undefined): void;
  holdRemoves(key: string, until: Promise<void>): void;
  holdReads(key: string, until: Promise<void>, entered?: () => void): void;
  /** Writes to this key wait for `until` before they land. */
  holdWrites(key: string, until: Promise<void>, entered?: () => void): void;
  readonly writeAttempts: readonly { readonly key: string; readonly value: StorageValue }[];
}

export interface FakeContextOptions {
  readonly directory: string;
  readonly workspaceID?: string;
  readonly seed?: Readonly<Record<string, StorageValue>>;
  readonly sharedStorage?: Map<string, StorageValue>;
  readonly sharedConnections?: ConnectionInfo[];
  readonly replayOnReload?: boolean;
  /** The registration with this name rejects, named like `session:retry` or `transform`. */
  readonly rejectRegistration?: string;
  /** `storage.remove` for this key never settles. */
  readonly hangRemoveKey?: string;
  /** `storage.get` for this key rejects. */
  readonly failGetKey?: string;
  readonly withoutIntegration?: boolean;
  readonly onDispose?: (name: string) => void;
}

export interface FakeIntegration {
  readonly connections: readonly ConnectionInfo[];
  readonly methods: readonly { readonly id: string; readonly type: "external"; readonly label: string }[];
  readonly statusCalls: readonly { readonly connection: ConnectionInfo; readonly status: ConnectionStatus | undefined }[];
  readonly statusAttempts: readonly { readonly connection: ConnectionInfo; readonly status: ConnectionStatus | undefined }[];
  readonly name: string | undefined;
  listed(): boolean;
  registered(): boolean;
  readonly connectCalls: readonly string[];
  readonly reloadsDuringTransform: number;
  readonly reloadCalls: number;
  failConnect(fail: boolean): void;
  failNextConnect(): void;
  failMethod(fail: boolean): void;
  failIntegrationReload(fail: boolean): void;
  failStatus(fail: boolean): void;
  failActive(fail: boolean): void;
  hideActiveStatus(hide: boolean): void;
  holdActive(until: Promise<void>, entered?: () => void): void;
  holdConnect(until: Promise<void>, entered?: () => void, finished?: () => void): void;
  holdStatus(until: Promise<void>, entered?: () => void): void;
  holdIntegrationReload(until: Promise<void>, entered?: () => void): void;
  seedConnection(connection: ConnectionInfo): void;
  removeConnections(): void;
}

function createIntegrationFake(register: (name: string) => Registration, connections: ConnectionInfo[], offered: () => ProviderAdd | undefined): { api: NonNullable<PluginContext["integration"]>; inspection: FakeIntegration } {
  const callbacks: ((editor: IntegrationEditor) => void)[] = [];
  const methods: { id: string; type: "external"; label: string }[] = [];
  const statusCalls: { connection: ConnectionInfo; status: ConnectionStatus | undefined }[] = [];
  const statusAttempts: { connection: ConnectionInfo; status: ConnectionStatus | undefined }[] = [];
  const connectCalls: string[] = [];
  const integrations = new Map<string, { name: string; methods: typeof methods }>();
  let name: string | undefined;
  let connectFails = false;
  let nextConnectFails = false;
  let methodFails = false;
  let reloadFails = false;
  let statusFails = false;
  let activeFails = false;
  let hideStatus = false;
  let activeHold: Promise<void> | undefined;
  let reloadHold: Promise<void> | undefined;
  let connectHold: Promise<void> | undefined;
  let statusHold: Promise<void> | undefined;
  let activeEntered: (() => void) | undefined;
  let connectEntered: (() => void) | undefined;
  let connectFinished: (() => void) | undefined;
  let statusEntered: (() => void) | undefined;
  let reloadEntered: (() => void) | undefined;
  let insideTransform = false;
  let reloadsDuringTransform = 0;
  let reloadCalls = 0;
  const replay = (): void => {
    name = undefined;
    methods.length = 0;
    integrations.clear();
    const editor: IntegrationEditor = {
      update: (id, update) => {
        const existing = integrations.get(id) ?? { name: id, methods: [] };
        const item = { id, name: existing.name };
        update(item);
        existing.name = item.name;
        integrations.set(id, existing);
        if (id === PROVIDER_ID) name = item.name;
      },
      method: { update: ({ integrationID, method }) => {
        if (methodFails) throw new Error("method failed");
        const existing = integrations.get(integrationID) ?? { name: integrationID, methods: [] };
        existing.methods.push(method);
        integrations.set(integrationID, existing);
        if (integrationID === PROVIDER_ID) { methods.push(method); name = existing.name; }
      } },
    };
    insideTransform = true;
    try { for (const callback of callbacks) callback(editor); } finally { insideTransform = false; }
  };
  const api: NonNullable<PluginContext["integration"]> = {
    transform: async (callback) => {
      const registration = register("integration");
      callbacks.push(callback);
      replay();
      let disposed = false;
      return { dispose: async () => {
        if (disposed) return;
        disposed = true;
        callbacks.splice(callbacks.indexOf(callback), 1);
        await registration.dispose();
        replay();
      } };
    },
    reload: async () => { reloadCalls += 1; if (insideTransform) reloadsDuringTransform += 1; reloadEntered?.(); await reloadHold; if (reloadFails) throw new Error("integration reload failed"); replay(); },
    connect: { external: async ({ integrationID, methodID }) => {
      connectCalls.push(methodID);
      connectEntered?.();
      try {
        if (!integrations.get(integrationID)?.methods.some((method) => method.id === methodID)) throw new Error("method not registered");
        await connectHold;
        if (nextConnectFails) { nextConnectFails = false; throw new Error("connect failed"); }
        if (connectFails) throw new Error("connect failed");
        connections.push({ type: "credential", id: `credential-${connections.length + 1}`, label: "Google Antigravity", method: "external" });
      } finally { connectFinished?.(); }
    } },
    connection: {
      active: async () => {
        activeEntered?.();
        await activeHold;
        if (activeFails) throw new Error("active failed");
        const connection = connections.at(-1);
        if (!connection || !hideStatus) return connection;
        return connection.type === "credential"
          ? { type: connection.type, id: connection.id, label: connection.label, method: connection.method }
          : { type: connection.type, name: connection.name };
      },
      status: async ({ connection, status }) => {
        statusAttempts.push({ connection, status });
        statusEntered?.();
        await statusHold;
        if (statusFails) throw new Error("status failed");
        statusCalls.push({ connection, status });
        const index = connections.findIndex((item) => item.type === "credential" && connection.type === "credential"
          ? item.id === connection.id
          : item.type === "env" && connection.type === "env" && item.name === connection.name);
        if (index >= 0) {
          const rest: ConnectionInfo = connection.type === "credential"
            ? { type: connection.type, id: connection.id, label: connection.label, method: connection.method }
            : { type: connection.type, name: connection.name };
          connections[index] = status === undefined ? rest : { ...rest, status };
        }
      },
    },
  };
  return {
    api,
    inspection: {
      connections, methods, statusCalls, statusAttempts, connectCalls,
      get name() { return name; },
      get reloadsDuringTransform() { return reloadsDuringTransform; },
      get reloadCalls() { return reloadCalls; },
      listed: () => {
        const activation = offered()?.info.activation;
        return activation === "enabled" || (activation === "auto" && (!integrations.has(PROVIDER_ID) || connections.length > 0));
      },
      registered: () => integrations.has(PROVIDER_ID) && methods.some((method) => method.id === "cli"),
      failConnect(fail) { connectFails = fail; },
      failNextConnect() { nextConnectFails = true; },
      failMethod(fail) { methodFails = fail; },
      failIntegrationReload(fail) { reloadFails = fail; },
      failStatus(fail) { statusFails = fail; },
      failActive(fail) { activeFails = fail; },
      hideActiveStatus(hide) { hideStatus = hide; },
      holdActive(until, entered) { activeHold = until; activeEntered = entered; },
      holdConnect(until, entered, finished) { connectHold = until; connectEntered = entered; connectFinished = finished; },
      holdStatus(until, entered) { statusHold = until; statusEntered = entered; },
      holdIntegrationReload(until, entered) { reloadHold = until; reloadEntered = entered; },
      seedConnection(connection) { connections.push(connection); },
      removeConnections() { connections.length = 0; },
    },
  };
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
  let toolCallback: ((editor: ToolEditor) => void) | undefined;
  let aiSdkCallback: AiSdkCallback | undefined;
  let reloads = 0;
  let lastReloadOffers: ProviderAdd[] = [];
  let lastOffer: ProviderAdd | undefined;
  let reloadsFail = false;
  let offersFail = false;
  let contextReadsFail = false;
  let failedWriteKey: string | undefined;
  let failedReadKey: string | undefined;
  const heldWrites = new Map<string, Promise<void>>();
  const writeEntries = new Map<string, () => void>();
  const writeAttempts: { key: string; value: StorageValue }[] = [];
  const heldReads = new Map<string, Promise<void>>();
  const readEntries = new Map<string, () => void>();
  const heldRemoves = new Map<string, Promise<void>>();

  const register = (name: string): Registration => {
    if (name === options.rejectRegistration) throw new Error(`The ${name} registration failed`);
    registrations.push(name);
    return { dispose: async () => { options.onDispose?.(name); disposed.push(name); } };
  };
  const integration = createIntegrationFake(register, options.sharedConnections ?? [], () => lastOffer);

  const permission: PluginContext["permission"] = {
    assert: async () => {},
    list: async () => [],
    reply: async () => {},
  };

  const context: PluginContext = {
    location: options.workspaceID === undefined
      ? { directory: options.directory, project: { directory: options.directory } }
      : { directory: options.directory, project: { directory: options.directory }, workspaceID: options.workspaceID },
    agent: { get: async () => ({ data: { permissions: [] } }) },
    tool: { transform: async (callback) => {
      const registration = register("tool");
      toolCallback = callback;
      return { dispose: async () => { toolCallback = undefined; await registration.dispose(); } };
    } },
    ...(options.withoutIntegration ? {} : { integration: integration.api }),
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
          lastOffer = lastReloadOffers.find((offer) => offer.info.id === PROVIDER_ID);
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
      get: async () => ({ permissions: [] }),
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
        readEntries.get(key)?.();
        await heldReads.get(key);
        if (key === options.failGetKey || key === failedReadKey) throw new Error("The storage read failed.");
        return storage.get(key);
      },
      set: async (key, value) => {
        writeAttempts.push({ key, value });
        writeEntries.get(key)?.();
        const hold = heldWrites.get(key);
        if (hold) await hold;
        if (key === failedWriteKey) throw new Error("The storage write failed.");
        storage.set(key, value);
      },
      remove: async (key) => {
        if (key === options.hangRemoveKey) return new Promise<void>(() => {});
        await heldRemoves.get(key);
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
    integration: integration.inspection,
    writeAttempts,
    reloadCount: () => reloads,
    reloadOffers: () => lastReloadOffers,
    failReloads(fail) { reloadsFail = fail; },
    failOffers(fail) { offersFail = fail; },
    runTransform(foreignRecord = false) {
      if (!transformCallback) throw new Error("The plugin did not register a provider transform");
      const added: ProviderAdd[] = [];
      const editor = createEditor(foreignRecord, added);
      transformCallback(offersFail ? { ...editor, add: () => { throw new Error("The offer failed."); } } : editor);
      lastOffer = added.find((offer) => offer.info.id === PROVIDER_ID);
      return added;
    },
    runToolTransform(editor) { toolCallback?.(editor); },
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
    failReads(key) { failedReadKey = key; },
    holdRemoves(key, until) { heldRemoves.set(key, until); },
    holdReads(key, until, entered) { heldReads.set(key, until); if (entered) readEntries.set(key, entered); },
    holdWrites(key, until, entered) {
      heldWrites.set(key, until);
      if (entered) writeEntries.set(key, entered);
    },
  };
}

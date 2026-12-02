import type { ConnectionInfo, PluginContext, Registration } from "./host.js";
import { PROVIDER_ID, PROVIDER_NAME } from "./catalog.js";
import { LOG_PREFIX } from "./model-discovery.js";

export const METHOD_ID = "cli";
export const STORAGE_KEY = "providerConnected";
const STATE_KEY = Symbol.for("openchamber.antigravity.provider-connection");
const CONNECT_WARNING = LOG_PREFIX + "Could not connect the Antigravity provider in OpenCode.";
const STATUS_WARNING = LOG_PREFIX + "Could not update the Antigravity provider status.";
const STORAGE_WARNING = LOG_PREFIX + "Could not save the Antigravity provider connection.";
const DEFAULT_DEADLINE_MS = 10_000;
const DEFAULT_CLEAR_RETRY_DELAYS_MS = [1000, 5000, 30000];

interface Instance {
  withdraw(): void;
  recovered(): void;
}
interface SharedState {
  lock: Promise<void>;
  reservation: Promise<void> | undefined;
  connectionSeen: boolean;
  abandoned: boolean;
  instances: Set<Instance>;
}
function isInstance(value: unknown): value is Instance {
  return typeof value === "object" && value !== null
    && "withdraw" in value && typeof value.withdraw === "function"
    && "recovered" in value && typeof value.recovered === "function";
}
function isSharedState(value: unknown): value is SharedState {
  return typeof value === "object" && value !== null
    && "lock" in value && value.lock instanceof Promise
    && "reservation" in value && (value.reservation === undefined || value.reservation instanceof Promise)
    && "connectionSeen" in value && typeof value.connectionSeen === "boolean"
    && "abandoned" in value && typeof value.abandoned === "boolean"
    && "instances" in value && value.instances instanceof Set
    && Array.from(value.instances).every(isInstance);
}
function sharedState(): SharedState {
  const current: unknown = Reflect.get(globalThis, STATE_KEY);
  if (isSharedState(current)) return current;
  const state: SharedState = { lock: Promise.resolve(), reservation: undefined, connectionSeen: false, abandoned: false, instances: new Set() };
  Reflect.set(globalThis, STATE_KEY, state);
  return state;
}

type DeadlineResult<T> = { readonly expired: false; readonly value: T } | { readonly expired: true };
async function deadline<T>(work: Promise<T>, milliseconds: number): Promise<DeadlineResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DeadlineResult<T>>((resolve) => {
    timer = setTimeout(() => { resolve({ expired: true }); }, milliseconds);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.then((value): DeadlineResult<T> => ({ expired: false, value })), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
async function withLock<T>(shared: SharedState, work: () => Promise<T>): Promise<T> {
  const previous = shared.lock;
  let unlock = (): void => {};
  shared.lock = new Promise<void>((resolve) => { unlock = resolve; });
  await previous;
  try { return await work(); } finally { unlock(); }
}
function connectionID(connection: ConnectionInfo): string {
  return connection.type === "credential" ? `credential:${connection.id}` : `env:${connection.name}`;
}

function createRetry(delays: readonly number[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let index = 0;
  return {
    current: () => generation,
    cancel: () => {
      generation += 1;
      index = 0;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    schedule: (expected: number, run: () => void) => {
      const delay = delays[index];
      if (expected !== generation || delay === undefined || timer) return;
      index += 1;
      timer = setTimeout(() => {
        timer = undefined;
        if (expected === generation) run();
      }, delay);
      timer.unref?.();
    },
  };
}

export interface ProviderConnectionOptions {
  readonly integration: PluginContext["integration"];
  readonly storage: PluginContext["storage"];
  readonly warn: (message: string) => void;
  readonly isOwned: () => boolean;
  readonly connectDeadlineMs?: number;
  readonly readDeadlineMs?: number;
  readonly clearRetryDelaysMs?: readonly number[];
}
export interface ProviderConnection {
  register(): Promise<Registration | undefined>;
  ownershipChanged(): Promise<void>;
  signedIn(): Promise<void>;
  signInNeeded(message: string): Promise<void>;
  close(): void;
}

export function createProviderConnection(options: ProviderConnectionOptions): ProviderConnection {
  const integration = options.integration;
  const shared = sharedState();
  let enabled = integration !== undefined
    && typeof integration.transform === "function" && typeof integration.reload === "function"
    && typeof integration.connect?.external === "function"
    && typeof integration.connection?.active === "function" && typeof integration.connection?.status === "function";
  let closed = false;
  let registration: Registration | undefined;
  let failure: Promise<void> | undefined;
  let pendingReload: Promise<void> = Promise.resolve();
  let pendingStatus: Promise<void> = Promise.resolve();
  let reported: { readonly connectionID: string; readonly message: string } | undefined;
  let flagKnown = false;
  const clearRetry = createRetry(options.clearRetryDelaysMs ?? DEFAULT_CLEAR_RETRY_DELAYS_MS);
  const flagRetry = createRetry(options.clearRetryDelaysMs ?? DEFAULT_CLEAR_RETRY_DELAYS_MS);
  let flagWrite: Promise<void> | undefined;
  const warnings = new Set<string>();
  const warnOnce = (message: string): void => {
    if (warnings.has(message)) return;
    warnings.add(message);
    try { options.warn(message); } catch { /* Logging must not change provider behavior. */ }
  };
  const ready = (): boolean => enabled && !closed && options.isOwned();

  const fail = (warn = true): Promise<void> => {
    if (failure) return failure;
    if (!enabled || closed || !integration) return Promise.resolve();
    enabled = false;
    if (warn) warnOnce(CONNECT_WARNING);
    failure = (async () => {
      try {
        if (!closed) await integration.reload();
      } catch {
        if (!closed) await registration?.dispose().catch(() => undefined);
      }
    })();
    return failure;
  };
  const saveFlag = async (): Promise<void> => {
    if (closed || flagKnown) return;
    if (flagWrite) return flagWrite;
    const generation = flagRetry.current();
    flagWrite = (async () => {
      try {
        if (shared.reservation) {
          const settled = await deadline(shared.reservation, options.readDeadlineMs ?? DEFAULT_DEADLINE_MS);
          if (settled.expired || closed) throw new Error("Pending reservation did not settle");
        }
        await options.storage.set(STORAGE_KEY, true);
        flagKnown = true;
        flagRetry.cancel();
      } catch {
        warnOnce(STORAGE_WARNING);
        if (!closed) flagRetry.schedule(generation, () => { void saveFlag(); });
      }
    })();
    try { await flagWrite; } finally { flagWrite = undefined; }
  };
  const enqueueStatus = (work: () => Promise<void>): Promise<void> => {
    pendingStatus = pendingStatus.then(work).catch(() => { warnOnce(STATUS_WARNING); });
    return pendingStatus;
  };
  const cancelClearRetry = (): void => {
    clearRetry.cancel();
  };
  const reportStatus = (message: string): Promise<void> => {
    cancelClearRetry();
    return enqueueStatus(async () => {
      if (!integration || !ready()) return;
      const connection = await integration.connection.active(PROVIDER_ID);
      if (!connection) return;
      shared.connectionSeen = true;
      if (!flagKnown) void saveFlag();
      if (!ready()) return;
      const id = connectionID(connection);
      if (reported?.connectionID === id && reported.message === message) return;
      await integration.connection.status({ integrationID: PROVIDER_ID, connection, status: { status: "needs_auth", message } });
      if (!closed) reported = { connectionID: id, message };
    });
  };
  const scheduleClearRetry = (generation: number): void => {
    if (!closed) clearRetry.schedule(generation, () => { void clearStatus(generation); });
  };
  const clearStatus = (generation: number): Promise<void> => enqueueStatus(async () => {
    if (!integration || !ready() || generation !== clearRetry.current()) return;
    try {
      const active = await integration.connection.active(PROVIDER_ID);
      if (!active || !ready() || generation !== clearRetry.current() || (!reported && active.status === undefined)) {
        if (generation === clearRetry.current()) cancelClearRetry();
        return;
      }
      await integration.connection.status({ integrationID: PROVIDER_ID, connection: active, status: undefined });
      if (!closed) reported = undefined;
      if (generation === clearRetry.current()) cancelClearRetry();
    } catch {
      warnOnce(STATUS_WARNING);
      scheduleClearRetry(generation);
    }
  });
  const instance: Instance = {
    withdraw: () => { void fail(); },
    recovered: () => { cancelClearRetry(); void clearStatus(clearRetry.current()); },
  };

  const readConnection = async (valid: () => boolean) => {
    const record = await options.storage.get(STORAGE_KEY);
    if (record === true) flagKnown = true;
    if (!integration || !valid()) return { record, active: undefined };
    const active = await integration.connection.active(PROVIDER_ID);
    if (active) shared.connectionSeen = true;
    return { record, active };
  };
  const connect = async (): Promise<void> => {
    if (!integration || !ready()) return;
    await integration.connect.external({ integrationID: PROVIDER_ID, methodID: METHOD_ID });
    shared.connectionSeen = true;
    void saveFlag();
  };
  const reserveFlag = async (): Promise<void> => {
    const write = options.storage.set(STORAGE_KEY, "pending");
    shared.reservation = write;
    try { await write; } finally {
      if (shared.reservation === write) shared.reservation = undefined;
    }
  };
  const abandon = (): void => {
    shared.abandoned = true;
    for (const item of shared.instances) item.withdraw();
  };
  type Outcome = { readonly active?: ConnectionInfo; readonly failed?: true; readonly storageFailed?: true; readonly abandoned?: true };
  const attempt = async (): Promise<Outcome> => {
    if (!integration || !ready()) return {};
    if (shared.abandoned) return { abandoned: true };
    if (shared.reservation) {
      try {
        const settled = await deadline(shared.reservation, options.readDeadlineMs ?? DEFAULT_DEADLINE_MS);
        if (settled.expired) return { failed: true };
      } catch { return { failed: true }; }
      if (!ready()) return {};
    }
    let valid = true;
    const reads = await deadline(readConnection(() => valid && ready()), options.readDeadlineMs ?? DEFAULT_DEADLINE_MS);
    if (reads.expired) { valid = false; return { failed: true }; }
    if (!ready()) return {};
    const { record, active } = reads.value;
    if (active) {
      if (record !== true) void saveFlag();
      return { active };
    }
    if (shared.connectionSeen || record === true) {
      if (shared.connectionSeen && record !== true) void saveFlag();
      return {};
    }
    if (record !== "pending") {
      try {
        const reserved = await deadline(reserveFlag(), options.readDeadlineMs ?? DEFAULT_DEADLINE_MS);
        if (reserved.expired) { warnOnce(STORAGE_WARNING); return { storageFailed: true }; }
      } catch {
        warnOnce(STORAGE_WARNING);
        return { storageFailed: true };
      }
    }
    if (!ready()) return {};
    const rechecked = await deadline(integration.connection.active(PROVIDER_ID), options.readDeadlineMs ?? DEFAULT_DEADLINE_MS);
    if (rechecked.expired) return { failed: true };
    if (rechecked.value) {
      shared.connectionSeen = true;
      void saveFlag();
      return { active: rechecked.value };
    }
    if (!ready() || shared.connectionSeen) return {};
    let written: DeadlineResult<void>;
    try {
      written = await deadline(connect(), options.connectDeadlineMs ?? DEFAULT_DEADLINE_MS);
    } catch {
      return { failed: true };
    }
    if (written.expired) { shared.abandoned = true; return { abandoned: true }; }
    if (!ready()) return {};
    const refreshed = await deadline(integration.connection.active(PROVIDER_ID), options.readDeadlineMs ?? DEFAULT_DEADLINE_MS);
    if (refreshed.expired) return { failed: true };
    return refreshed.value ? { active: refreshed.value } : {};
  };

  return {
    register: async () => {
      if (!enabled || closed || !integration) return undefined;
      if (shared.abandoned) { await fail(); return undefined; }
      shared.instances.add(instance);
      let finishRegistration = (): void => {};
      const registrationReady = new Promise<void>((resolve) => { finishRegistration = resolve; });
      try {
        registration = await integration.transform((editor) => {
          if (!ready()) return;
          try {
            editor.method.update({ integrationID: PROVIDER_ID, method: { id: METHOD_ID, type: "external", label: "Antigravity CLI sign-in" } });
          } catch {
            queueMicrotask(() => { void registrationReady.then(() => fail()); });
            return;
          }
          try { editor.update(PROVIDER_ID, (item) => { item.name = PROVIDER_NAME; }); } catch { /* Name is optional. */ }
        });
        return registration;
      } catch {
        await fail();
        return undefined;
      } finally { finishRegistration(); }
    },
    ownershipChanged: () => {
      if (!enabled || closed || !integration) return Promise.resolve();
      pendingReload = pendingReload.then(async () => {
        if (closed || !enabled) return;
        if (shared.abandoned) { await fail(); return; }
        try { await integration.reload(); } catch { await fail(); }
      });
      return pendingReload;
    },
    signedIn: async () => {
      if (!ready() || !integration) return;
      await pendingReload;
      if (!ready()) return;
      let outcome: Outcome;
      try { outcome = await withLock(shared, attempt); } catch { outcome = { failed: true }; }
      if (outcome.abandoned) { abandon(); await fail(); return; }
      if (outcome.storageFailed) { await fail(false); return; }
      if (outcome.failed) { await fail(); return; }
      if (ready() && outcome.active) {
        for (const item of shared.instances) item.recovered();
        await pendingStatus;
      }
    },
    signInNeeded: async (message) => {
      if (!ready() || !integration) return;
      if (shared.abandoned) { await fail(); return; }
      await reportStatus(message);
    },
    close: () => { closed = true; cancelClearRetry(); flagRetry.cancel(); shared.instances.delete(instance); },
  };
}

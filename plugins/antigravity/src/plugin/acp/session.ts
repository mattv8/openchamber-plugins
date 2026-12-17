import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { AgentConnection, AgentSession, ConversationState, SessionLayer, SessionLayerOptions, TurnObserver, TurnRequest, TurnResult } from "../types.js";
import { AgentFailure } from "../types.js";
import { chooseOption, warnRelayRefusal } from "./permission.js";
import { createBridge, type Bridge } from "../bridge/index.js";
import { ModeLost } from "./modes.js";
import { ConversationLost } from "../continuity/checkpoint.js";
import { accountChangePending, accountInvalidationVersion, conversationRevision } from "../conversation-store.js";

const DEFAULT_CANCEL_DEADLINE_MS = 10_000;
const PERMISSION_DRAIN_MS = 3_000;
const STEERING_DRAIN_MS = 3_000;
const CLOSE_DEADLINE_MS = 5_000;
const CLOSE_FAILURE_MESSAGE = "The Antigravity CLI did not exit.";
const UNCERTAIN_STEERING_KEY = Symbol.for("openchamber.antigravity.uncertain-steering");
const shared = globalThis as typeof globalThis & { [UNCERTAIN_STEERING_KEY]?: Set<string> };

interface ActiveTurn {
  readonly controller: AbortController;
  readonly agent: string;
  readonly permissions: Set<() => void>;
  readonly tasks: Set<Promise<unknown>>;
  readonly feedback: Set<string>;
  readonly sessionID: string;
  state: "preparing" | "prompting" | "ended";
  stopped: { error: unknown } | undefined;
}

interface Conversation {
  readonly bridge?: Bridge;
  readonly sessionID: string;
  readonly sessionId: string;
  readonly connection: AgentConnection;
  readonly connectionKey: Promise<AgentConnection>;
  readonly accountGeneration: string | undefined;
  readonly binding?: { state: "pending" | "ready" | "failed"; removal: Promise<void>; revision: string | undefined; started?: Promise<void> };
  model: string | undefined;
  active: ActiveTurn | undefined;
}

function relay(input: unknown, server: string): boolean {
  return typeof input === "object" && input !== null && "ServerName" in input && input.ServerName === server;
}

function relayDecision(request: RequestPermissionRequest, conversation: Conversation): "allow" | "cancel" | undefined {
  const call = request.toolCall;
  const raw = call.rawInput;
  const named = call.name === "call_mcp_tool";
  if (!raw || typeof raw !== "object") return named ? "cancel" : undefined;
  if (!named && !("ServerName" in raw) && !("ToolName" in raw)) return undefined;
  if (!named || call.kind !== "execute" || call.locations?.length || !conversation.connection.supportsHttp) return "cancel";
  if (Object.keys(raw).length !== 3
    || !("ServerName" in raw) || typeof raw.ServerName !== "string"
    || !("ToolName" in raw) || typeof raw.ToolName !== "string"
    || !("Arguments" in raw) || !raw.Arguments || typeof raw.Arguments !== "object" || Array.isArray(raw.Arguments)) return "cancel";
  const once = request.options.filter((option) => option.kind === "allow_once");
  if (once.length !== 1 || !once[0]?.optionId || new Set(request.options.map((option) => option.optionId)).size !== request.options.length) return "cancel";
  return conversation.bridge?.offers(raw.ServerName, raw.ToolName) ? "allow" : "cancel";
}

function abortError(): Error {
  const error = new Error("The turn was aborted");
  error.name = "AbortError";
  return error;
}

export function createSessionLayer(options: SessionLayerOptions, timing: { cancelDeadlineMs?: number; permissionDrainMs?: number; closeDeadlineMs?: number; steeringDrainMs?: number } = {}): SessionLayer {
  let connecting: Promise<AgentConnection> | undefined;
  let connected: AgentConnection | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let retiring: Promise<void> | undefined;
  const connectionCloses = new WeakMap<AgentConnection, Promise<void>>();
  const uncertainConnections = new WeakSet<AgentConnection>();
  const conversations = new Map<string, Conversation>();
  // A replacement transport can resume the same ACP session after a timeout.
  const modeSessions = new Map<string, string>();
  const emptySessions = new Map<string, string>();
  const heldTurns = new Map<string, { connection: AgentConnection; sessionId: string; marker: string }>();
  const queues = new Map<string, Promise<void>>();
  const uncertainSteering = shared[UNCERTAIN_STEERING_KEY] ??= new Set<string>();
  const steeringKey = (sessionID: string) => JSON.stringify([options.directory, sessionID]);
  const generations = new Map<string, number>();
  const tombstones = new Map<string, Promise<void>>();
  const retirements = new Map<string, Promise<void>>();
  const retiringConversations = new Map<string, { conversation: Conversation; closed: boolean }>();
  const invalidations = new Map<string, Set<() => void>>();
  const writes = new Map<string, Set<Promise<void>>>();
  const drains = new Map<string, Promise<void>>();
  const closes = new Set<Promise<void>>();
  const starts = new Set<Promise<void>>();
  let closeFailed = false;
  let work = 0;
  let retireWhenIdle = false;
  const deadline = timing.cancelDeadlineMs ?? DEFAULT_CANCEL_DEADLINE_MS;

  function maybeRetire() {
    if (!retireWhenIdle || work || conversations.size || retiringConversations.size || queues.size || !connected || !connecting || uncertainConnections.has(connected)) return;
    retireWhenIdle = false;
    void forget(connecting);
  }

  function trackWork<T>(promise: Promise<T>): Promise<T> {
    work++;
    void promise.then(
      () => { work--; maybeRetire(); },
      () => { work--; maybeRetire(); },
    );
    return promise;
  }

  function endTurn(turn: ActiveTurn) {
    if (turn.state === "ended") return;
    turn.state = "ended";
    for (const cancel of turn.permissions) cancel();
    if (turn.tasks.size) {
      const drain = drainPermissions(turn.tasks);
      drains.set(turn.sessionID, drain);
      void drain.then(() => { if (drains.get(turn.sessionID) === drain) drains.delete(turn.sessionID); });
    }
  }

  async function drainPermissions(tasks: Set<Promise<unknown>>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timing.permissionDrainMs ?? PERMISSION_DRAIN_MS); });
    try {
      await Promise.race([Promise.allSettled([...tasks]), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function stopTurn(turn: ActiveTurn) {
    turn.controller.abort();
    endTurn(turn);
  }

  function closeConnection(connection: AgentConnection): Promise<void> {
    const existing = connectionCloses.get(connection);
    if (existing) return existing;
    const closingConnection = Promise.resolve().then(() => connection.close()).catch(() => { closeFailed = true; });
    connectionCloses.set(connection, closingConnection);
    closes.add(closingConnection);
    void closingConnection.then(() => { closes.delete(closingConnection); });
    return closingConnection;
  }

  function closeBridge(bridge: Bridge) {
    const pending = bridge.close().catch(() => { closeFailed = true; });
    closes.add(pending);
    void pending.then(() => { closes.delete(pending); });
    return pending;
  }

  async function waitForCloses() {
    if (closes.size === 0 && starts.size === 0) {
      if (closeFailed) throw new AgentFailure("other", CLOSE_FAILURE_MESSAGE);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new AgentFailure("other", CLOSE_FAILURE_MESSAGE)); }, timing.closeDeadlineMs ?? CLOSE_DEADLINE_MS);
    });
    const settle = async () => {
      while (closes.size || starts.size) await Promise.all([...closes, ...starts]);
      if (closeFailed) throw new AgentFailure("other", CLOSE_FAILURE_MESSAGE);
    };
    try {
      await Promise.race([settle(), deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function forget(connection: Promise<AgentConnection>): Promise<void> | undefined {
    if (connecting !== connection) return;
    connecting = undefined;
    const current = connected;
    connected = undefined;
    for (const conversation of conversations.values()) {
      if (conversation.connection.advertisedMode?.(conversation.sessionId)) modeSessions.set(conversation.sessionID, conversation.sessionId);
      if (conversation.active) stopTurn(conversation.active);
      if (conversation.bridge) void closeBridge(conversation.bridge);
    }
    conversations.clear();
    heldTurns.clear();
    if (current) {
      const pending = closeConnection(current);
      retiring = pending;
      void pending.then(() => { if (retiring === pending) retiring = undefined; });
      return pending;
    }
  }

  function isUnresponsive(error: unknown): boolean {
    return error instanceof AgentFailure && error.reason === "unresponsive";
  }

  async function control<T>(connection: AgentConnection, call: () => Promise<T>): Promise<T> {
    try {
      return await trackWork(call());
    } catch (error) {
      if (isUnresponsive(error) && connected === connection && connecting) {
        void forget(connecting);
      }
      throw error;
    }
  }

  async function closeSession(connection: AgentConnection, id: string): Promise<boolean> {
    try {
      await control(connection, () => connection.closeSession(id));
      return true;
    } catch (error) {
      if (isUnresponsive(error)) throw error;
      return false;
    }
  }

  function canAllow(request: RequestPermissionRequest) {
    return request.options.some((option) => option.kind === "allow_once");
  }

  async function permission(key: Promise<AgentConnection>, request: RequestPermissionRequest, incoming: AbortSignal): Promise<RequestPermissionResponse> {
    if (connecting !== key || incoming.aborted) return chooseOption(request, "cancel");
    const matches = [...conversations.values()].filter((item) => item.connectionKey === key && item.sessionId === request.sessionId);
    const conversation = matches.length === 1 ? matches[0] : undefined;
    const turn = conversation?.active;
    if (!conversation || !turn || turn.state !== "prompting" || turn.controller.signal.aborted) return chooseOption(request, "cancel");
    const decision = relayDecision(request, conversation);
    if (decision) {
      if (decision === "cancel") warnRelayRefusal(options.warn);
      return chooseOption(request, decision);
    }
    if (!canAllow(request)) return chooseOption(request, "cancel");
    const controller = new AbortController();
    const signal = controller.signal;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (decision: "allow" | "reject" | "cancel") => {
        if (settled) return;
        settled = true;
        incoming.removeEventListener("abort", cancel);
        turn.controller.signal.removeEventListener("abort", cancel);
        turn.permissions.delete(cancel);
        controller.abort();
        resolve(chooseOption(request, decision));
      };
      const cancel = () => { finish("cancel"); };
      turn.permissions.add(cancel);
      incoming.addEventListener("abort", cancel, { once: true });
      turn.controller.signal.addEventListener("abort", cancel, { once: true });
      const task = Promise.resolve().then(() => {
        if (settled) return undefined;
        return options.askPermission({
        sessionID: conversation.sessionID,
        agent: turn.agent,
        request,
        }, signal);
      });
      turn.tasks.add(task);
      void task.then(
        () => { turn.tasks.delete(task); },
        () => { turn.tasks.delete(task); },
      );
      void task.then(
        (outcome) => {
          if (connecting !== key || conversation.active !== turn || turn.state !== "prompting" || signal.aborted || outcome === undefined) return finish("cancel");
          if (typeof outcome === "object") turn.feedback.add(outcome.feedback);
          finish(outcome === "allowed" ? "allow" : "reject");
        },
        (error: unknown) => {
          if (settled) return;
          turn.stopped = { error };
          turn.controller.abort();
          finish("cancel");
        },
      );
    });
  }

  function connect(): Promise<AgentConnection> {
    if (closed) return Promise.reject(abortError());
    if (connecting) return connecting;
    const pending: Promise<AgentConnection> = Promise.resolve().then(async () => {
      await retiring;
      if (closed) throw abortError();
      if (closeFailed) throw new AgentFailure("other", CLOSE_FAILURE_MESSAGE);
      return options.connect({ permission: (request, signal) => permission(pending, request, signal) });
    });
    let established = false;
    connecting = pending;
    void pending.then(
      (connection) => {
        if (connecting !== pending) return;
        established = true;
        connected = connection;
        void connection.closed.then(() => { forget(pending); }, () => { forget(pending); });
      },
      () => { forget(pending); },
    );
    const start = pending.then(
      (connection) => established ? undefined : closeConnection(connection),
      () => {},
    );
    starts.add(start);
    void start.then(() => { starts.delete(start); });
    return pending;
  }

  function reportModels(session: AgentSession) {
    if (session.models.length) options.onModels(session.models);
  }

  function valid(sessionID: string, generation: number) {
    return !closed && (generations.get(sessionID) ?? 0) === generation;
  }

  function requireValid(sessionID: string, generation: number) {
    if (!valid(sessionID, generation)) throw abortError();
  }

  async function readAccount(sessionID: string, generation: number) {
    const version = accountInvalidationVersion();
    const current = await options.store.accountGeneration?.();
    requireValid(sessionID, generation);
    if (accountInvalidationVersion() !== version || accountChangePending(current)) throw abortError();
    return { current, version };
  }

  async function requireAccount(sessionID: string, generation: number, expected: string | undefined) {
    const { current, version } = await readAccount(sessionID, generation);
    if (current !== expected) throw abortError();
    return version;
  }

  function requireAccountVersion(sessionID: string, generation: number, version: number, expected: string | undefined) {
    requireValid(sessionID, generation);
    if (accountInvalidationVersion() !== version || accountChangePending(expected)) throw abortError();
  }

  function trackWrite(sessionID: string, write: Promise<void>) {
    const pending = writes.get(sessionID) ?? new Set<Promise<void>>();
    writes.set(sessionID, pending);
    pending.add(write);
    void write.then(
      () => { pending.delete(write); if (pending.size === 0 && writes.get(sessionID) === pending) writes.delete(sessionID); },
      () => { pending.delete(write); if (pending.size === 0 && writes.get(sessionID) === pending) writes.delete(sessionID); },
    );
    return write;
  }

  async function writeBinding(input: { sessionID: string; sessionId: string; revision: string | undefined; valid: () => boolean }, condition: "revision" | "vacant") {
    const conditional = condition === "vacant" ? options.store.setIfVacant : options.store.setIfRevision;
    if (conditional) {
      if (!await conditional(input)) throw abortError();
      return;
    }
    const current = condition === "vacant" ? await options.store.get(input.sessionID) : await conversationRevision(options.store, input.sessionID);
    if (current !== (condition === "vacant" ? undefined : input.revision) || !input.valid()) throw abortError();
    await options.store.set(input.sessionID, input.sessionId);
  }

  async function removeBinding(sessionID: string, revision: string | undefined) {
    if (options.store.removeIfRevision) {
      if (!await options.store.removeIfRevision(sessionID, revision)) throw abortError();
    } else {
      if (await conversationRevision(options.store, sessionID) !== revision) throw abortError();
      await options.store.remove(sessionID);
    }
  }

  async function openConversation(sessionID: string, generation: number, bridge?: Bridge, rebindID?: string, expectedAccount?: { value: string | undefined }): Promise<{ conversation: Conversation; state: ConversationState }> {
    const existing = conversations.get(sessionID);
    if (existing) return { conversation: existing, state: "continued" };
    let accountGeneration: string | undefined;
    if (expectedAccount) {
      await requireAccount(sessionID, generation, expectedAccount.value);
      accountGeneration = expectedAccount.value;
    } else {
      accountGeneration = (await readAccount(sessionID, generation)).current;
    }
    const connectionPromise = connect();
    const connection = await connectionPromise;
    requireValid(sessionID, generation);
    const revision = await conversationRevision(options.store, sessionID);
    const saved = rebindID ?? (tombstones.has(sessionID) ? undefined : await options.store.get(sessionID));
    requireValid(sessionID, generation);
    if (!tombstones.has(sessionID) && await conversationRevision(options.store, sessionID) !== revision) throw abortError();
    requireValid(sessionID, generation);
    if (connecting !== connectionPromise) throw abortError();
    let session: AgentSession | undefined;
    let binding: Conversation["binding"];
    let state: ConversationState = "fresh";
    if (saved && connection.supportsResume !== false) {
      try {
        session = await control(connection, () => connection.resumeSession(saved, options.directory, bridge?.server));
        state = "resumed";
      } catch (error) {
        if (rebindID || isUnresponsive(error)) throw error;
        requireValid(sessionID, generation);
        session = undefined;
      }
    }
    if (session && state === "resumed") {
      try {
        requireValid(sessionID, generation);
        const current = await options.store.get(sessionID);
        requireValid(sessionID, generation);
        if (current !== saved || await conversationRevision(options.store, sessionID) !== revision || connecting !== connectionPromise) throw abortError();
        requireValid(sessionID, generation);
        if (!rebindID) await trackWrite(sessionID, writeBinding({
          sessionID, sessionId: session.sessionId, revision,
          valid: () => valid(sessionID, generation) && connecting === connectionPromise,
        }, "revision"));
      } catch (error) {
        void closeSession(connection, session.sessionId).catch(() => {});
        throw error;
      }
    }
    if (!session) {
      session = await control(connection, () => connection.newSession(options.directory, bridge?.server));
      if (!valid(sessionID, generation) || connecting !== connectionPromise) {
        void closeSession(connection, session.sessionId).catch(() => {});
        throw abortError();
      }
      const removal = tombstones.get(sessionID);
      if (removal) {
        const id = session.sessionId;
        const pendingBinding: NonNullable<Conversation["binding"]> = { state: "pending", removal, revision };
        binding = pendingBinding;
        const write = removal.then(async () => {
          if (valid(sessionID, generation) && conversations.get(sessionID)?.sessionId === id) {
            const started = writeBinding({
              sessionID, sessionId: id, revision,
              valid: () => valid(sessionID, generation) && connecting === connectionPromise && conversations.get(sessionID)?.sessionId === id,
            }, "vacant");
            pendingBinding.started = started;
            await started;
            if (tombstones.get(sessionID) === removal) tombstones.delete(sessionID);
          }
        });
        void trackWrite(sessionID, write).then(
          () => { pendingBinding.state = "ready"; },
          () => { pendingBinding.state = "failed"; },
        );
      } else {
        try {
          if (await conversationRevision(options.store, sessionID) !== revision || !valid(sessionID, generation) || connecting !== connectionPromise) throw abortError();
          await trackWrite(sessionID, writeBinding({
            sessionID, sessionId: session.sessionId, revision,
            valid: () => valid(sessionID, generation) && connecting === connectionPromise,
          }, "revision"));
        } catch (error) {
          void closeSession(connection, session.sessionId).catch(() => {});
          throw error;
        }
      }
    }
    try {
      await requireAccount(sessionID, generation, accountGeneration);
    } catch (error) {
      void closeSession(connection, session.sessionId).catch(() => {});
      throw error;
    }
    if (!valid(sessionID, generation) || connecting !== connectionPromise) {
      void closeSession(connection, session.sessionId).catch(() => {});
      throw abortError();
    }
    reportModels(session);
    if (state === "fresh") {
      modeSessions.delete(sessionID);
      emptySessions.set(sessionID, session.sessionId);
    }
    const conversation: Conversation = {
      ...(bridge ? { bridge } : {}),
      ...(binding ? { binding } : {}),
      sessionID, sessionId: session.sessionId, connection, connectionKey: connectionPromise, accountGeneration, model: session.currentModel, active: undefined,
    };
    if (connecting === connectionPromise) conversations.set(sessionID, conversation);
    return { conversation, state };
  }

  async function waitForPrompt(prompt: Promise<TurnResult>, conversation: Conversation, turn: ActiveTurn): Promise<TurnResult> {
    const signal = turn.controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const abandoned = new Promise<"abandoned">((resolve) => {
      onAbort = () => { timer = setTimeout(() => { resolve("abandoned"); }, deadline); };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    const finishPrompt = () => {
      if (turn.state !== "prompting") return;
      turn.state = "preparing";
      for (const cancel of turn.permissions) cancel();
    };
    const settled = prompt.then(
      (value) => { finishPrompt(); return { kind: "resolved" as const, value }; },
      (error: unknown) => { finishPrompt(); return { kind: "rejected" as const, error }; },
    );
    try {
      const outcome = await Promise.race([settled, abandoned]);
      if (outcome === "abandoned") {
        if (conversations.get(conversation.sessionID) === conversation) {
          conversations.delete(conversation.sessionID);
          if (conversation.bridge) void closeBridge(conversation.bridge);
          const removal = options.store.remove(conversation.sessionID);
          tombstones.set(conversation.sessionID, removal);
          void removal.then(
            () => { if (tombstones.get(conversation.sessionID) === removal) tombstones.delete(conversation.sessionID); },
            () => {},
          );
        }
        void closeSession(conversation.connection, conversation.sessionId).catch(() => {});
      }
      if (turn.stopped) throw turn.stopped.error;
      if (signal.aborted) throw abortError();
      if (outcome === "abandoned") throw abortError();
      if (outcome.kind === "rejected") throw outcome.error;
      return outcome.value;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async function runTurn(request: TurnRequest, observer: TurnObserver, signal: AbortSignal, generation: number, recovered = false): Promise<TurnResult> {
    if (uncertainSteering.has(steeringKey(request.sessionID))) throw new Error("Antigravity could not confirm steering delivery. Start a new session.");
    await retirements.get(request.sessionID);
    await drains.get(request.sessionID);
    requireValid(request.sessionID, generation);
    if (signal.aborted) throw abortError();
    let existing = conversations.get(request.sessionID);
    if (existing) {
      const { current: account } = await readAccount(request.sessionID, generation);
      if (conversations.get(request.sessionID) !== existing) throw abortError();
      if (account !== existing.accountGeneration) {
        if (existing.binding?.state === "pending") throw abortError();
        conversations.delete(request.sessionID);
        await closeSession(existing.connection, existing.sessionId);
        existing = undefined;
      }
    }
    if (existing) {
      if (existing.binding?.state === "failed") throw abortError();
      if (existing.binding?.state === "pending" && (tombstones.get(request.sessionID) !== existing.binding.removal || (request.native && existing.connection.canRebind))) throw abortError();
      if (existing.binding?.state === "pending") {
        const revision = await conversationRevision(options.store, request.sessionID);
        requireValid(request.sessionID, generation);
        if (revision !== existing.binding.revision || conversations.get(request.sessionID) !== existing || conversations.get(request.sessionID)?.binding?.state !== "pending" || tombstones.get(request.sessionID) !== existing.binding.removal) throw abortError();
      }
      if (existing.binding?.state !== "pending") {
        const saved = await options.store.get(request.sessionID);
        requireValid(request.sessionID, generation);
        if (conversations.get(request.sessionID) !== existing) throw abortError();
        if (saved !== existing.sessionId) {
          conversations.delete(request.sessionID);
          await closeSession(existing.connection, existing.sessionId);
          existing = undefined;
        }
      }
    }
    const rotate = existing && request.native && existing.connection.canRebind && existing.connection.supportsResume !== false ? existing : undefined;
    const bridge = request.native && (!existing || rotate) ? await createBridge() : undefined;
    let ready = false;
    let deliveryStarted = false;
    let dispose: (() => void) | undefined;
    try {
      requireValid(request.sessionID, generation);
      if (signal.aborted) throw abortError();
      if (bridge && request.native) dispose = bridge.begin({ ...request.native, signal, ready: () => ready });
      if (rotate) {
        await control(rotate.connection, () => rotate.connection.closeSession(rotate.sessionId, "rebind"));
        requireValid(request.sessionID, generation);
        if (conversations.get(request.sessionID) !== rotate) throw abortError();
        conversations.delete(request.sessionID);
        const saved = await options.store.get(request.sessionID);
        requireValid(request.sessionID, generation);
        if (saved !== rotate.sessionId) throw abortError();
        await requireAccount(request.sessionID, generation, rotate.accountGeneration);
      }
      const { conversation, state } = await openConversation(request.sessionID, generation, bridge, rotate?.sessionId, rotate ? { value: rotate.accountGeneration } : undefined);
      return await promptConversation(request, {
        ...observer,
        beforePrompt() {
          deliveryStarted = true;
          return observer.beforePrompt();
        },
      }, signal, generation, conversation, state, (active) => {
        ready = active;
        if (!active) dispose?.();
      });
    } catch (error) {
      if ((!(error instanceof ConversationLost) && (!(error instanceof ModeLost) || rotate)) || deliveryStarted || recovered || !valid(request.sessionID, generation)) throw error;
      const stale = conversations.get(request.sessionID);
      if (!stale) throw error;
      const pendingBinding = stale.binding?.state === "pending";
      let revision: string | undefined;
      if (!pendingBinding) {
        revision = await conversationRevision(options.store, request.sessionID);
        if (await options.store.get(request.sessionID) !== stale.sessionId) throw abortError();
      }
      requireValid(request.sessionID, generation);
      conversations.delete(request.sessionID);
      heldTurns.delete(request.sessionID);
      if (error instanceof ConversationLost) {
        emptySessions.delete(request.sessionID);
        modeSessions.delete(request.sessionID);
      }
      await closeSession(stale.connection, stale.sessionId);
      requireValid(request.sessionID, generation);
      if (pendingBinding && stale.binding?.started) {
        await stale.binding.started.catch(() => {});
        requireValid(request.sessionID, generation);
        revision = await conversationRevision(options.store, request.sessionID);
        requireValid(request.sessionID, generation);
        const current = await options.store.get(request.sessionID);
        requireValid(request.sessionID, generation);
        if (current === stale.sessionId) {
          await removeBinding(request.sessionID, revision);
          requireValid(request.sessionID, generation);
        }
      } else if (!pendingBinding) {
        await removeBinding(request.sessionID, revision);
        requireValid(request.sessionID, generation);
      }
    } finally {
      dispose?.();
      if (bridge) await closeBridge(bridge);
    }
    return runTurn(request, observer, signal, generation, true);
  }

  async function promptConversation(request: TurnRequest, observer: TurnObserver, signal: AbortSignal, generation: number, conversation: Conversation, state: ConversationState, setReady: (active: boolean) => void): Promise<TurnResult> {
    requireValid(request.sessionID, generation);
    if (signal.aborted) throw abortError();
    const controller = new AbortController();
    const turn: ActiveTurn = { controller, agent: request.agent, sessionID: request.sessionID, stopped: undefined, state: "preparing", permissions: new Set(), tasks: new Set(), feedback: new Set() };
    conversation.active = turn;
    const cancel = () => { stopTurn(turn); };
    const withdraw = () => { setReady(false); };
    controller.signal.addEventListener("abort", withdraw, { once: true });
    signal.addEventListener("abort", cancel, { once: true });
    let steeringDrain: Promise<void> | undefined;
    const drainSteering = () => steeringDrain ??= (async () => {
      if (!observer.drainSteers) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const completed = await Promise.race([
          Promise.resolve().then(() => observer.drainSteers!()).then(() => true),
          new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timing.steeringDrainMs ?? STEERING_DRAIN_MS); }),
        ]);
        if (completed) return;
        throw new Error("Antigravity could not confirm steering delivery. Start a new session.");
      } catch (error) {
        uncertainSteering.add(steeringKey(request.sessionID));
        if (conversations.get(request.sessionID) === conversation) conversations.delete(request.sessionID);
        emptySessions.delete(request.sessionID);
        modeSessions.delete(request.sessionID);
        void (async () => {
          const revision = await conversationRevision(options.store, request.sessionID);
          if (await options.store.get(request.sessionID) !== conversation.sessionId) return;
          if (options.store.removeIfRevision) await options.store.removeIfRevision(request.sessionID, revision);
          else if (await conversationRevision(options.store, request.sessionID) === revision) await options.store.remove(request.sessionID);
        })().catch(() => {});
        void closeSession(conversation.connection, conversation.sessionId).catch(() => {});
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();
    try {
      await requireAccount(request.sessionID, generation, conversation.accountGeneration);
      const empty = emptySessions.get(request.sessionID) === conversation.sessionId;
      const held = heldTurns.get(request.sessionID);
      const continuity = await request.continuity?.prepare({
        sessionId: conversation.sessionId, generation: conversation.accountGeneration, fresh: empty, hasPlan: Boolean(request.previousPlan),
        embedded: Boolean(conversation.connection.supportsEmbeddedContext),
        verifiedPages: Boolean(observer.claimPages),
        ...(held?.connection === conversation.connection && held.sessionId === conversation.sessionId ? { held: held.marker } : {}),
      });
      const history = continuity?.history;
      if (history && !conversation.connection.supportsEmbeddedContext) throw new Error("The Antigravity CLI cannot receive conversation history. Update the CLI or start a new session.");
      const previousPlan = empty && !history && conversation.connection.supportsEmbeddedContext ? request.previousPlan : undefined;
      // Some clients load MCP descriptions only after choosing a tool. List current names
      // separately from the user's text, without displacing history or a plan.
      const directory = continuity && !history && !previousPlan && !continuity.omittedBackground &&
        conversation.connection.supportsHttp && conversation.connection.supportsEmbeddedContext
        ? conversation.bridge?.directory() : undefined;
      const directoryBytes = directory ? Buffer.byteLength(directory) : 0;
      const toolDirectory = continuity && directoryBytes <= continuity.remaining ? directory : undefined;
      observer.onConversation(empty ? "fresh" : state, Boolean(previousPlan || history), continuity?.partial);
      if (continuity?.omittedBackground) {
        observer.onUpdate({ kind: "message", text: "_Antigravity could not include the background result. Check the task for its output._\n\n" });
      }
      if (request.slug !== conversation.model) {
        await control(conversation.connection, () => conversation.connection.setModel(conversation.sessionId, request.slug));
        conversation.model = request.slug;
      }
      const select = conversation.connection.selectMode;
      const readOnly = request.native && select ? await options.readOnly?.(request.agent, request.sessionID) ?? false : false;
      const confirmMode = async () => {
        if (!request.native || !select) return;
        if (controller.signal.aborted) throw abortError();
        if (conversation.connection.advertisedMode?.(conversation.sessionId)) {
          modeSessions.set(request.sessionID, conversation.sessionId);
        } else if (modeSessions.get(request.sessionID) === conversation.sessionId) {
          throw new Error("The resumed Antigravity session lost its mode selector");
        }
        await control(conversation.connection, () => select(conversation.sessionId, request.agent, readOnly));
      };
      await requireAccount(request.sessionID, generation, conversation.accountGeneration);
      await confirmMode();
      if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
      await requireAccount(request.sessionID, generation, conversation.accountGeneration);
      const restore = await observer.beforePrompt();
      if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
      let parts = request.prompt;
      let result: TurnResult | undefined;
      let delivered = false;
      const markDelivered = () => {
        if (delivered) return;
        delivered = true;
        if (request.continuity) heldTurns.set(request.sessionID, {
          connection: conversation.connection, sessionId: conversation.sessionId, marker: request.continuity.marker,
        });
      };
      const relayed = new Set<string>();
      while (true) {
        try {
          const version = await requireAccount(request.sessionID, generation, conversation.accountGeneration);
          await confirmMode();
          requireAccountVersion(request.sessionID, generation, version, conversation.accountGeneration);
        } catch (error) {
          if (!result && restore && !controller.signal.aborted && valid(request.sessionID, generation)) await restore();
          throw error;
        }
        if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
        if (!result && observer.claimPages) {
          try {
            parts = await observer.claimPages(controller.signal);
            if (continuity?.omittedInstruction) parts = parts.filter(part => part !== continuity.omittedInstruction);
            if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
            if (!parts.length) throw new Error("Page answer delivery could not be confirmed. Please resend if needed.");
          } catch (error) {
            if (restore && !controller.signal.aborted && valid(request.sessionID, generation)) await restore();
            throw error;
          }
          let version: number;
          try {
            version = await requireAccount(request.sessionID, generation, conversation.accountGeneration);
          } catch (error) {
            if (restore && !controller.signal.aborted && valid(request.sessionID, generation)) await restore();
            throw error;
          }
          try {
            await confirmMode();
            requireAccountVersion(request.sessionID, generation, version, conversation.accountGeneration);
          } catch {
            if (restore && !controller.signal.aborted && valid(request.sessionID, generation)) await restore();
            throw new Error("Antigravity could not confirm its mode. The page answer was not sent. Please reply in chat.");
          }
          if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
        }
        if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
        if (!result && continuity) {
          let rollback: (() => Promise<void>) | undefined;
          try {
            rollback = await continuity.reserve();
            const version = await requireAccount(request.sessionID, generation, conversation.accountGeneration);
            requireAccountVersion(request.sessionID, generation, version, conversation.accountGeneration);
            if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
            if (continuity.claimBackground && !continuity.claimBackground()) {
              throw new Error("Antigravity could not confirm delivery of the background result. Check the original task before retrying.");
            }
          } catch (error) {
            await rollback?.();
            if (restore && !controller.signal.aborted && valid(request.sessionID, generation)) await restore();
            throw error;
          }
        }
        turn.state = "prompting";
        setReady(true);
        emptySessions.delete(request.sessionID);
        const steeringAccountVersion = accountInvalidationVersion();
        const prompt = trackWork(conversation.connection.prompt({
          sessionId: conversation.sessionId,
          ...(!result && previousPlan ? { previousPlan } : {}),
          ...(!result && history ? { history } : {}),
          ...(!result && toolDirectory ? { toolDirectory } : {}),
          parts,
          signal: controller.signal,
          ...(!result && continuity && observer.onSteer ? {
            onSteer: (send: (text: string) => boolean) => observer.onSteer!(
              send,
              () => conversation.active === turn && turn.state === "prompting" && !controller.signal.aborted &&
                valid(request.sessionID, generation) && turn.permissions.size === 0 && turn.feedback.size === 0 &&
                accountInvalidationVersion() === steeringAccountVersion && !accountChangePending(conversation.accountGeneration),
              async () => !request.native || !select || (await options.readOnly?.(request.agent, request.sessionID) ?? false) === readOnly,
              continuity.recordSteer,
              continuity.remaining - (toolDirectory ? directoryBytes : 0),
            ),
          } : {}),
          onUpdate: (update) => {
            if (update.kind === "tool-call" || update.kind === "tool-call-update") uncertainConnections.add(conversation.connection);
            if (conversation.active !== turn || controller.signal.aborted) return;
            if (!result) markDelivered();
            if (conversation.bridge && "call" in update) {
              if (relay(update.call.rawInput, conversation.bridge.server.name)) relayed.add(update.call.toolCallId);
              if (relayed.has(update.call.toolCallId)) return;
            }
            observer.onUpdate(update);
          },
        }));
        const current = await waitForPrompt(prompt, conversation, turn);
        if (!result) markDelivered();
        setReady(false);
        await drainSteering();
        await drainPermissions(turn.tasks);
        if (turn.stopped) throw turn.stopped.error;
        if (controller.signal.aborted) throw abortError();
        const contextWindow = current.contextWindow ?? result?.contextWindow;
        result = {
          ...current,
          ...(contextWindow === undefined ? {} : { contextWindow }),
          usage: current.usage || result?.usage ? {
            output: (result?.usage?.output ?? 0) + (current.usage?.output ?? 0),
            thought: (result?.usage?.thought ?? 0) + (current.usage?.thought ?? 0),
          } : undefined,
        };
        if (current.stopReason === "cancelled" || turn.feedback.size === 0) return result;
        parts = [{ kind: "text", text: [...turn.feedback].join("\n\n") }];
        turn.feedback.clear();
      }
    } finally {
      controller.signal.removeEventListener("abort", withdraw);
      withdraw();
      endTurn(turn);
      signal.removeEventListener("abort", cancel);
      try {
        await drainSteering();
      } finally {
        if (conversation.active === turn) conversation.active = undefined;
      }
    }
  }

  return {
    listModels() {
      return trackWork((async () => {
        const connection = await connect();
        if (closed) throw abortError();
        const session = await control(connection, () => connection.newSession(options.directory));
        if (closed) {
          void closeSession(connection, session.sessionId).catch(() => {});
          throw abortError();
        }
        reportModels(session);
        await closeSession(connection, session.sessionId);
        return session.models;
      })());
    },
    run(request, observer, signal) {
      if (closed) return Promise.reject(abortError());
      if (uncertainSteering.has(steeringKey(request.sessionID))) return Promise.reject(new Error("Antigravity could not confirm steering delivery. Start a new session."));
      const generation = generations.get(request.sessionID) ?? 0;
      const previous = queues.get(request.sessionID) ?? Promise.resolve();
      const result = trackWork(previous.then(() => runTurn(request, observer, signal, generation)));
      const tail = result.then(() => {}, () => {}).then(async () => { await drains.get(request.sessionID); });
      queues.set(request.sessionID, tail);
      void tail.then(() => {
        if (queues.get(request.sessionID) === tail) queues.delete(request.sessionID);
        maybeRetire();
      });
      const callbacks = invalidations.get(request.sessionID) ?? new Set<() => void>();
      invalidations.set(request.sessionID, callbacks);
      let invalidate!: () => void;
      const cancelled = new Promise<never>((_, reject) => { invalidate = () => { reject(abortError()); }; });
      callbacks.add(invalidate);
      return Promise.race([result, cancelled]).finally(() => {
        callbacks.delete(invalidate);
        if (callbacks.size === 0 && invalidations.get(request.sessionID) === callbacks) invalidations.delete(request.sessionID);
      });
    },
    remove(sessionID) {
      heldTurns.delete(sessionID);
      const previousRetirement = retirements.get(sessionID);
      let resolveBarrier!: () => void;
      let rejectBarrier!: (error: unknown) => void;
      const barrier = new Promise<void>((resolve, reject) => { resolveBarrier = resolve; rejectBarrier = reject; });
      retirements.set(sessionID, barrier);
      void barrier.catch(() => {});
      const result = trackWork((async () => {
        modeSessions.delete(sessionID);
        emptySessions.delete(sessionID);
        generations.set(sessionID, (generations.get(sessionID) ?? 0) + 1);
        for (const invalidate of invalidations.get(sessionID) ?? []) invalidate();
        invalidations.delete(sessionID);
        queues.delete(sessionID);
        let conversation = conversations.get(sessionID);
        conversations.delete(sessionID);
        if (conversation) retiringConversations.set(sessionID, { conversation, closed: false });
        if (conversation?.active) stopTurn(conversation.active);
        await previousRetirement?.catch(() => {});
        const retirement = retiringConversations.get(sessionID);
        conversation ??= retirement?.conversation;
        await Promise.allSettled([...(writes.get(sessionID) ?? [])]);
        const retiredRevision = await conversationRevision(options.store, sessionID);
        const retiredID = await options.store.get(sessionID);
        if (conversation?.bridge) await closeBridge(conversation.bridge);
        let failure: unknown;
        let sessionClosed = retirement?.closed ?? false;
        if (conversation && !sessionClosed) {
          try {
            sessionClosed = await closeSession(conversation.connection, conversation.sessionId);
            if (retirement) retirement.closed = sessionClosed;
          } catch (error) {
            failure = error;
          }
        }
        await tombstones.get(sessionID)?.catch(() => {});
        if (!conversation || retiredID === conversation.sessionId) {
          if (options.store.removeIfRevision) await options.store.removeIfRevision(sessionID, retiredRevision);
          else if (await conversationRevision(options.store, sessionID) === retiredRevision) await options.store.remove(sessionID);
        }
        if (conversation) retireWhenIdle = sessionClosed;
        if (failure !== undefined) throw failure;
        if (retiringConversations.get(sessionID) === retirement) retiringConversations.delete(sessionID);
      })());
      void result.then(
        () => {
          if (retirements.get(sessionID) === barrier) retirements.delete(sessionID);
          resolveBarrier();
        },
        (error: unknown) => { rejectBarrier(error); },
      );
      return result;
    },
    close() {
      if (closing) return closing;
      closed = true;
      for (const callbacks of invalidations.values()) for (const invalidate of callbacks) invalidate();
      invalidations.clear();
      queues.clear();
      const pending = connecting;
      if (pending) void forget(pending);
      closing = waitForCloses();
      return closing;
    },
  };
}

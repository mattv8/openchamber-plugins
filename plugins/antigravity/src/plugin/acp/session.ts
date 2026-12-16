import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { AgentConnection, AgentSession, ConversationState, SessionLayer, SessionLayerOptions, TurnObserver, TurnRequest, TurnResult } from "../types.js";
import { AgentFailure } from "../types.js";
import { chooseOption, warnRelayRefusal } from "./permission.js";
import { createBridge, type Bridge } from "../bridge/index.js";
import { ModeLost } from "./modes.js";

const DEFAULT_CANCEL_DEADLINE_MS = 10_000;
const PERMISSION_DRAIN_MS = 3_000;
const CLOSE_DEADLINE_MS = 5_000;
const CLOSE_FAILURE_MESSAGE = "The Antigravity CLI did not exit.";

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

export function createSessionLayer(options: SessionLayerOptions, timing: { cancelDeadlineMs?: number; permissionDrainMs?: number; closeDeadlineMs?: number } = {}): SessionLayer {
  let connecting: Promise<AgentConnection> | undefined;
  let connected: AgentConnection | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const conversations = new Map<string, Conversation>();
  // A replacement transport can resume the same ACP session after a timeout.
  const modeSessions = new Map<string, string>();
  const queues = new Map<string, Promise<void>>();
  const generations = new Map<string, number>();
  const tombstones = new Map<string, Promise<void>>();
  const invalidations = new Map<string, Set<() => void>>();
  const writes = new Map<string, Set<Promise<void>>>();
  const drains = new Map<string, Promise<void>>();
  const closes = new Set<Promise<void>>();
  const starts = new Set<Promise<void>>();
  let closeFailed = false;
  const deadline = timing.cancelDeadlineMs ?? DEFAULT_CANCEL_DEADLINE_MS;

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
    const closingConnection = Promise.resolve().then(() => connection.close()).catch(() => { closeFailed = true; });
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
    if (current) return closeConnection(current);
  }

  function isUnresponsive(error: unknown): boolean {
    return error instanceof AgentFailure && error.reason === "unresponsive";
  }

  async function control<T>(connection: AgentConnection, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (isUnresponsive(error) && connected === connection && connecting) {
        void forget(connecting);
      }
      throw error;
    }
  }

  async function closeSession(connection: AgentConnection, id: string): Promise<void> {
    try {
      await control(connection, () => connection.closeSession(id));
    } catch (error) {
      if (isUnresponsive(error)) throw error;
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
    const pending: Promise<AgentConnection> = Promise.resolve().then(() => options.connect({
      permission: (request, signal) => permission(pending, request, signal),
    }));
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

  async function openConversation(sessionID: string, generation: number, bridge?: Bridge, rebindID?: string): Promise<{ conversation: Conversation; state: ConversationState }> {
    const existing = conversations.get(sessionID);
    if (existing) return { conversation: existing, state: "continued" };
    const connectionPromise = connect();
    const connection = await connectionPromise;
    requireValid(sessionID, generation);
    const saved = rebindID ?? (tombstones.has(sessionID) ? undefined : await options.store.get(sessionID));
    requireValid(sessionID, generation);
    let session: AgentSession | undefined;
    let state: ConversationState = "fresh";
    if (saved) {
      try {
        session = await control(connection, () => connection.resumeSession(saved, options.directory, bridge?.server));
        state = "resumed";
      } catch (error) {
        if (rebindID || isUnresponsive(error)) throw error;
        requireValid(sessionID, generation);
        session = undefined;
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
        const write = removal.catch(() => {}).then(async () => {
          if (valid(sessionID, generation) && conversations.get(sessionID)?.sessionId === id) {
            await options.store.set(sessionID, id);
            if (tombstones.get(sessionID) === removal) tombstones.delete(sessionID);
          }
        });
        void trackWrite(sessionID, write).catch(() => {});
      } else {
        try {
          await trackWrite(sessionID, options.store.set(sessionID, session.sessionId));
        } catch (error) {
          void closeSession(connection, session.sessionId).catch(() => {});
          throw error;
        }
      }
    }
    if (!valid(sessionID, generation) || connecting !== connectionPromise) {
      void closeSession(connection, session.sessionId).catch(() => {});
      throw abortError();
    }
    reportModels(session);
    if (state === "fresh") modeSessions.delete(sessionID);
    const conversation: Conversation = {
      ...(bridge ? { bridge } : {}),
      sessionID, sessionId: session.sessionId, connection, connectionKey: connectionPromise, model: session.currentModel, active: undefined,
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
    await drains.get(request.sessionID);
    requireValid(request.sessionID, generation);
    if (signal.aborted) throw abortError();
    const existing = conversations.get(request.sessionID);
    const rotate = existing && request.native && existing.connection.canRebind;
    const bridge = request.native && (!existing || rotate) ? await createBridge() : undefined;
    let ready = false;
    let deliveryStarted = false;
    let dispose: (() => void) | undefined;
    try {
      requireValid(request.sessionID, generation);
      if (signal.aborted) throw abortError();
      if (bridge && request.native) dispose = bridge.begin({ ...request.native, signal, ready: () => ready });
      if (rotate) {
        await control(existing.connection, () => existing.connection.closeSession(existing.sessionId, "rebind"));
        requireValid(request.sessionID, generation);
        if (conversations.get(request.sessionID) !== existing) throw abortError();
        conversations.delete(request.sessionID);
      }
      const { conversation, state } = await openConversation(request.sessionID, generation, bridge, rotate ? existing.sessionId : undefined);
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
      if (!(error instanceof ModeLost) || rotate || deliveryStarted || recovered || !valid(request.sessionID, generation)) throw error;
      const stale = conversations.get(request.sessionID);
      if (!stale) throw error;
      conversations.delete(request.sessionID);
      await closeSession(stale.connection, stale.sessionId);
      await options.store.remove(request.sessionID);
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
    try {
      observer.onConversation(state);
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
      await confirmMode();
      if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
      const restore = await observer.beforePrompt();
      if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
      let parts = request.prompt;
      let result: TurnResult | undefined;
      const relayed = new Set<string>();
      while (true) {
        try {
          await confirmMode();
        } catch (error) {
          if (!result && restore && !controller.signal.aborted && valid(request.sessionID, generation)) await restore();
          throw error;
        }
        if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
        if (!result && observer.claimPages) {
          parts = await observer.claimPages(controller.signal);
          if (controller.signal.aborted) throw turn.stopped?.error ?? abortError();
          if (!parts.length) throw new Error("Page answer delivery could not be confirmed. Please resend if needed.");
        }
        turn.state = "prompting";
        setReady(true);
        const prompt = conversation.connection.prompt({
          sessionId: conversation.sessionId,
          parts,
          signal: controller.signal,
          onUpdate: (update) => {
            if (conversation.active !== turn || controller.signal.aborted) return;
            if (conversation.bridge && "call" in update) {
              if (relay(update.call.rawInput, conversation.bridge.server.name)) relayed.add(update.call.toolCallId);
              if (relayed.has(update.call.toolCallId)) return;
            }
            observer.onUpdate(update);
          },
        });
        const current = await waitForPrompt(prompt, conversation, turn);
        setReady(false);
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
      if (conversation.active === turn) conversation.active = undefined;
    }
  }

  return {
    async listModels() {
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
    },
    run(request, observer, signal) {
      if (closed) return Promise.reject(abortError());
      const generation = generations.get(request.sessionID) ?? 0;
      const previous = queues.get(request.sessionID) ?? Promise.resolve();
      const result = previous.then(() => runTurn(request, observer, signal, generation));
      const tail = result.then(() => {}, () => {}).then(async () => { await drains.get(request.sessionID); });
      queues.set(request.sessionID, tail);
      void tail.then(() => { if (queues.get(request.sessionID) === tail) queues.delete(request.sessionID); });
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
    async remove(sessionID) {
      modeSessions.delete(sessionID);
      generations.set(sessionID, (generations.get(sessionID) ?? 0) + 1);
      for (const invalidate of invalidations.get(sessionID) ?? []) invalidate();
      invalidations.delete(sessionID);
      queues.delete(sessionID);
      const conversation = conversations.get(sessionID);
      conversations.delete(sessionID);
      if (conversation?.active) stopTurn(conversation.active);
      if (conversation?.bridge) await closeBridge(conversation.bridge);
      let failure: unknown;
      if (conversation) {
        try {
          await closeSession(conversation.connection, conversation.sessionId);
        } catch (error) {
          failure = error;
        }
      }
      await Promise.allSettled([...(writes.get(sessionID) ?? [])]);
      await tombstones.get(sessionID)?.catch(() => {});
      await options.store.remove(sessionID);
      if (failure !== undefined) throw failure;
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

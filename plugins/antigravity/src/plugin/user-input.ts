import { randomUUID } from "node:crypto";
import type { PluginContext } from "./host.js";
import type { PromptPart, SubmittedInput } from "./types.js";

/** The fields of a request message that the plugin reads. */
export interface RequestMessage {
  readonly id?: string;
  readonly role: string;
}

export interface InputRegistry {
  /** Holds the input for one request and returns its token. */
  offer(sessionID: string, input: SubmittedInput | undefined): string;
  /** Returns the input once, and only to the session it was offered for. */
  take(token: string | undefined, sessionID: string): SubmittedInput | undefined;
  /** Drops everything held for the session. */
  forget(sessionID: string): void;
}

export interface InputRegistryOptions {
  readonly token?: () => string;
  readonly limit?: number;
}

/**
 * The messages users submitted to a session and the agent has not been handed yet, oldest first. Every plugin
 * instance shares the storage, so for a tracked session the stored list is the authority for each decision.
 */
export interface Outbox {
  /** A user submitted this message. Never rejects. */
  submitted(sessionID: string, messageID: string): Promise<void>;
  /** The submitted ids not yet handed to the agent. Rejects when storage cannot be read; the next call reads again. */
  pending(sessionID: string): Promise<readonly string[]>;
  /** The session uses this provider, so its outbox is kept in storage from now on. Rejects when the write fails. */
  track(sessionID: string): Promise<void>;
  /**
   * Removes ids that are about to be handed to the agent. Rejects, and writes nothing, when one of them is no longer
   * pending; rejects too when the write fails. Memory is then unchanged.
   */
  handedOver(sessionID: string, messageIDs: readonly string[]): Promise<void>;
  /** Empties the session's list; writes storage only when the session is tracked. Never rejects. */
  clear(sessionID: string): Promise<void>;
  forget(sessionID: string): Promise<void>;
}

export interface OutboxOptions {
  readonly idLimit?: number;
  readonly sessionLimit?: number;
}

interface StoredRecord {
  readonly id: string;
  readonly type: string;
  readonly text: string | undefined;
  readonly files: readonly unknown[];
}

interface Offer {
  readonly sessionID: string;
  readonly input: SubmittedInput | undefined;
}

interface FileData {
  /** The media type a `data:` URL declares; undefined for bare base64. */
  readonly mime: string | undefined;
  readonly base64: string;
}

interface SessionOutbox {
  /** True once the session's key exists in storage. */
  tracked: boolean;
  /** This instance's view: for a tracked session, the stored list plus `unsaved`; otherwise the notes held in memory. */
  ids: string[];
  /** Notes of a tracked session whose write has not succeeded yet. */
  unsaved: string[];
}

const ASSISTANT_ROLE = "assistant";
const USER_TYPE = "user";
const IMAGE_MIME_PREFIX = "image/";
const DATA_URL_PREFIX = "data:";
const BASE64_MARKER = "base64";
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64_UNIT_LENGTH = 4;
const WHITESPACE_PATTERN = /\s+/g;
const DEFAULT_TOKEN_LIMIT = 200;
const DEFAULT_ID_LIMIT = 50;
const DEFAULT_SESSION_LIMIT = 500;
const OUTBOX_KEY_PREFIX = "outbox:";
const STALE_HANDOVER_MESSAGE = "The message is no longer pending, so it was not handed over again.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function messagesAfterLastAssistant(messages: readonly RequestMessage[]): readonly RequestMessage[] {
  let start = 0;
  messages.forEach((message, index) => {
    if (message.role === ASSISTANT_ROLE) start = index + 1;
  });
  return messages.slice(start);
}

// The stored list arrives bare or inside the `data` envelope of the HTTP response.
function storedList(storedRecords: unknown): unknown[] | undefined {
  if (Array.isArray(storedRecords)) return storedRecords;
  if (isRecord(storedRecords) && Array.isArray(storedRecords.data)) return storedRecords.data;
  return undefined;
}

function parseRecord(value: unknown): StoredRecord | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.type !== "string") return undefined;
  return {
    id: value.id,
    type: value.type,
    text: typeof value.text === "string" ? value.text : undefined,
    files: Array.isArray(value.files) ? value.files : [],
  };
}

// Duplicate ids make the store ambiguous, so the whole store is unknown.
function parseRecords(storedRecords: unknown): Map<string, StoredRecord> | undefined {
  const list = storedList(storedRecords);
  if (list === undefined) return undefined;
  const records = new Map<string, StoredRecord>();
  for (const item of list) {
    const record = parseRecord(item);
    if (record === undefined || records.has(record.id)) return undefined;
    records.set(record.id, record);
  }
  return records;
}

function fileData(source: string): FileData | undefined {
  if (!source.startsWith(DATA_URL_PREFIX)) return { mime: undefined, base64: source };
  const comma = source.indexOf(",");
  if (comma < 0) return undefined;
  const [mime = "", ...params] = source.slice(DATA_URL_PREFIX.length, comma).split(";");
  if (params.at(-1) !== BASE64_MARKER) return undefined;
  return { mime, base64: source.slice(comma + 1) };
}

// Base64 encodes whole groups of four characters, so a stored value of another length is damaged.
function isPlausibleBase64(value: string): boolean {
  return value.length >= BASE64_UNIT_LENGTH && value.length % BASE64_UNIT_LENGTH === 0 && BASE64_PATTERN.test(value);
}

function imagePart(file: unknown): PromptPart | undefined {
  if (!isRecord(file) || typeof file.data !== "string") return undefined;
  const data = fileData(file.data);
  if (data === undefined) return undefined;
  const declared = typeof file.mime === "string" ? file.mime : undefined;
  if (declared !== undefined && data.mime !== undefined && declared !== data.mime) return undefined;
  const mimeType = declared ?? data.mime;
  if (mimeType === undefined || !mimeType.startsWith(IMAGE_MIME_PREFIX)) return undefined;
  const base64 = data.base64.replace(WHITESPACE_PATTERN, "");
  return isPlausibleBase64(base64) ? { kind: "image", data: base64, mimeType } : undefined;
}

function submittedParts(record: StoredRecord): PromptPart[] {
  const parts: PromptPart[] = record.text ? [{ kind: "text", text: record.text }] : [];
  for (const file of record.files) {
    const part = imagePart(file);
    if (part) parts.push(part);
  }
  return parts;
}

function recordFor(message: RequestMessage, records: ReadonlyMap<string, StoredRecord>): StoredRecord | undefined {
  return typeof message.id === "string" ? records.get(message.id) : undefined;
}

/**
 * The user input a request adds: the slice after its last assistant message, restricted to messages that the outbox
 * holds as submitted and that the store records as user messages. `undefined` means the stored records cannot be
 * read, so the caller must fail closed.
 */
export function submittedInput(requestMessages: readonly RequestMessage[], storedRecords: unknown, pending: readonly string[]): SubmittedInput | undefined {
  const records = parseRecords(storedRecords);
  if (records === undefined) return undefined;
  const submitted = new Set(pending);
  const parts: PromptPart[] = [];
  const messageIDs: string[] = [];
  for (const message of messagesAfterLastAssistant(requestMessages)) {
    const record = recordFor(message, records);
    if (record === undefined || record.type !== USER_TYPE || !submitted.has(record.id)) continue;
    parts.push(...submittedParts(record));
    messageIDs.push(record.id);
  }
  return { parts, messageIDs };
}

export function firstSubmittedText(storedRecords: unknown): string | undefined {
  const records = parseRecords(storedRecords);
  if (records === undefined) return undefined;
  for (const record of records.values()) {
    if (record.type === USER_TYPE && record.text) return record.text;
  }
  return undefined;
}

export function createInputRegistry(options: InputRegistryOptions = {}): InputRegistry {
  const newToken = options.token ?? randomUUID;
  const limit = options.limit ?? DEFAULT_TOKEN_LIMIT;
  const offers = new Map<string, Offer>();

  const evictOldest = (): void => {
    while (offers.size > limit) {
      const oldest = offers.keys().next();
      if (oldest.done) return;
      offers.delete(oldest.value);
    }
  };

  return {
    offer(sessionID, input) {
      const token = newToken();
      offers.set(token, { sessionID, input });
      evictOldest();
      return token;
    },
    take(token, sessionID) {
      if (token === undefined) return undefined;
      const offer = offers.get(token);
      if (offer === undefined || offer.sessionID !== sessionID) return undefined;
      offers.delete(token);
      return offer.input;
    },
    forget(sessionID) {
      for (const [token, offer] of offers) {
        if (offer.sessionID === sessionID) offers.delete(token);
      }
    },
  };
}

function outboxKey(sessionID: string): string {
  return OUTBOX_KEY_PREFIX + sessionID;
}

// The stored value must be a list of non-empty ids; anything else counts as empty.
function storedIDs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter((item: unknown): item is string => typeof item === "string" && item.length > 0);
  return ids.length === value.length ? ids : [];
}

// Keeps the newest ids; the oldest are dropped beyond the limit.
function appendID(ids: readonly string[], messageID: string, limit: number): string[] {
  return [...ids.filter((id) => id !== messageID), messageID].slice(-limit);
}

function mergeIDs(first: readonly string[], second: readonly string[], limit: number): string[] {
  return second.reduce((ids, id) => appendID(ids, id, limit), first.slice(-limit));
}

// Drops the least recently used session with nothing tracked first; a tracked one reloads from storage.
function evictionVictim(sessions: ReadonlyMap<string, SessionOutbox>, keep: string): string | undefined {
  const others = [...sessions].filter(([sessionID]) => sessionID !== keep);
  return (others.find(([, state]) => !state.tracked) ?? others[0])?.[0];
}

async function settle(step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch {
    // Best effort: the memory state stays as it is.
  }
}

async function succeeded(step: () => Promise<void>): Promise<boolean> {
  try {
    await step();
    return true;
  } catch {
    return false;
  }
}

export function createOutbox(storage: PluginContext["storage"], options: OutboxOptions = {}): Outbox {
  const idLimit = options.idLimit ?? DEFAULT_ID_LIMIT;
  const sessionLimit = options.sessionLimit ?? DEFAULT_SESSION_LIMIT;
  const sessions = new Map<string, SessionOutbox>();
  const tails = new Map<string, Promise<void>>();

  // Runs the task after the session's earlier ones; a failed task does not block the next.
  const enqueue = <T>(sessionID: string, task: () => Promise<T>): Promise<T> => {
    const result = (tails.get(sessionID) ?? Promise.resolve()).then(task);
    const tail = result.then(() => undefined, () => undefined);
    tails.set(sessionID, tail);
    void tail.then(() => {
      if (tails.get(sessionID) === tail) tails.delete(sessionID);
    });
    return result;
  };

  // Touching a session moves it to the newest position in the map.
  const stateOf = (sessionID: string): SessionOutbox => {
    const state = sessions.get(sessionID) ?? { tracked: false, ids: [], unsaved: [] };
    sessions.delete(sessionID);
    sessions.set(sessionID, state);
    while (sessions.size > sessionLimit) {
      const victim = evictionVictim(sessions, sessionID);
      if (victim === undefined) break;
      sessions.delete(victim);
    }
    return state;
  };

  // Reads the stored list, so every decision for a tracked session uses it. A session whose key appears is tracked
  // from then on; this instance's notes then join the stored list.
  const refresh = async (sessionID: string, state: SessionOutbox): Promise<void> => {
    const value = await storage.get(outboxKey(sessionID));
    if (value !== undefined && !state.tracked) {
      state.tracked = true;
      state.unsaved = [...state.ids];
    }
    if (state.tracked) state.ids = mergeIDs(storedIDs(value), state.unsaved, idLimit);
  };

  // Writes the list; only after the write succeeded does memory take it and the session count as tracked.
  const commit = async (sessionID: string, state: SessionOutbox, ids: readonly string[]): Promise<void> => {
    await storage.set(outboxKey(sessionID), [...ids]);
    state.ids = [...ids];
    state.unsaved = [];
    state.tracked = true;
  };

  return {
    submitted(sessionID, messageID) {
      return enqueue(sessionID, async () => {
        const state = stateOf(sessionID);
        const fresh = await succeeded(() => refresh(sessionID, state));
        state.ids = appendID(state.ids, messageID, idLimit);
        if (!state.tracked) return;
        state.unsaved = appendID(state.unsaved, messageID, idLimit);
        if (fresh) await settle(() => commit(sessionID, state, state.ids));
      }).catch(() => undefined);
    },
    pending(sessionID) {
      return enqueue(sessionID, async () => {
        const state = stateOf(sessionID);
        await refresh(sessionID, state);
        return [...state.ids];
      });
    },
    track(sessionID) {
      return enqueue(sessionID, async () => {
        const state = stateOf(sessionID);
        const wasTracked = state.tracked;
        await refresh(sessionID, state);
        if (!wasTracked) await commit(sessionID, state, state.ids);
      });
    },
    handedOver(sessionID, messageIDs) {
      return enqueue(sessionID, async () => {
        const state = stateOf(sessionID);
        await refresh(sessionID, state);
        if (messageIDs.some((id) => !state.ids.includes(id))) throw new Error(STALE_HANDOVER_MESSAGE);
        await commit(sessionID, state, state.ids.filter((id) => !messageIDs.includes(id)));
      });
    },
    clear(sessionID) {
      return enqueue(sessionID, async () => {
        const state = stateOf(sessionID);
        state.ids = [];
        state.unsaved = [];
        if (state.tracked) await settle(() => commit(sessionID, state, []));
      }).catch(() => undefined);
    },
    forget(sessionID) {
      return enqueue(sessionID, async () => {
        sessions.delete(sessionID);
        await settle(() => storage.remove(outboxKey(sessionID)));
      });
    },
  };
}

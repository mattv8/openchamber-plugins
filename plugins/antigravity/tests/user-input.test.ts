import { expect, test } from "bun:test";
import type { PluginContext } from "../src/plugin/host.js";
import { createInputRegistry, createOutbox, firstSubmittedText, submittedInput, type RequestMessage } from "../src/plugin/user-input.js";
import * as userInput from "../src/plugin/user-input.js";
import type { PromptPart } from "../src/plugin/types.js";

type StorageValue = Parameters<PluginContext["storage"]["set"]>[1];

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const OUTBOX_KEY = "outbox:s1";

test("page candidates come only from matching synthetic records in the incoming slice", () => {
  const records = [
    { id: "old", type: "synthetic", text: "old", metadata: { source: "openchamber-page-answer", callId: "old-call", outcome: "answered" } },
    { id: "page", type: "synthetic", text: "hello", metadata: { source: "openchamber-page-answer", callId: "call", outcome: "answered" } },
    { id: "bad", type: "synthetic", text: "bad", metadata: { source: "openchamber-page-answer", callId: "bad", outcome: "ui-not-drawn" } },
  ];
  const requests = [message("old"), message("reply", "assistant"), message("page"), message("bad")];
  expect(userInput.pageCandidates(requests, records)).toEqual([{ messageID: "page", callID: "call", sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" }]);
});

test("duplicate page calls or request IDs fail closed", () => {
  const page = (id: string) => ({ id, type: "synthetic", text: id, metadata: { source: "openchamber-page-answer", callId: "same", outcome: "declined" } });
  expect(userInput.pageCandidates([message("a"), message("b")], [page("a"), page("b")])).toEqual([]);
  expect(userInput.pageCandidates([message("a"), message("a")], [page("a")])).toEqual([]);
});

test("conflicting page IDs and calls do not suppress unrelated answers", () => {
  const page = (id: string, callId: string) => ({ id, type: "synthetic", text: id, metadata: { source: "openchamber-page-answer", callId, outcome: "answered" } });
  const records = [page("a", "shared"), page("b", "shared"), page("duplicate", "d"), page("valid", "v")];
  const requests = [message("a"), message("b"), message("duplicate"), message("duplicate"), message("valid")];
  expect(userInput.pageCandidates(requests, records).map((answer) => answer.messageID)).toEqual(["valid"]);
});

test("more than 50 unique page candidates are retained for batching", () => {
  const records = Array.from({ length: 101 }, (_, index) => ({
    id: `m${index}`, type: "synthetic", text: `answer ${index}`,
    metadata: { source: "openchamber-page-answer", callId: `c${index}`, outcome: "answered" },
  }));
  expect(userInput.pageCandidates(records.map((record) => message(record.id)), records).map((answer) => answer.messageID))
    .toEqual(records.map((record) => record.id));
});

function message(id: string | undefined, role = "user"): RequestMessage {
  return id === undefined ? { role } : { id, role };
}

function idsOf(requests: readonly RequestMessage[]): string[] {
  return requests.flatMap((request) => (typeof request.id === "string" ? [request.id] : []));
}

function userRecord(id: string, text?: string, files?: readonly unknown[]) {
  return { id, type: "user", ...(text === undefined ? {} : { text }), ...(files === undefined ? {} : { files }) };
}

function syntheticRecord(id: string, text: string) {
  return { id, type: "synthetic", text };
}

function textPart(text: string): PromptPart {
  return { kind: "text", text };
}

function imageFile(data: string, mime = "image/png"): Record<string, unknown> {
  return { data, mime, source: { type: "inline" }, name: "image.png" };
}

// The parts a request adds when every message of the request is pending.
function partsOf(requests: readonly RequestMessage[], stored: unknown, pending: readonly string[] = idsOf(requests)): readonly PromptPart[] | undefined {
  return submittedInput(requests, stored, pending)?.parts;
}

interface Faults {
  failGet: boolean;
  failSet: boolean;
  /** Writes wait for this promise before they land. */
  holdSet?: Promise<void>;
}

function memoryStorage(seed: Readonly<Record<string, StorageValue>> = {}) {
  const values = new Map<string, StorageValue>(Object.entries(seed));
  const faults: Faults = { failGet: false, failSet: false };
  const writes: string[] = [];
  const storage: PluginContext["storage"] = {
    get: async (key) => {
      if (faults.failGet) throw new Error("storage read failed");
      return values.get(key);
    },
    set: async (key, value) => {
      if (faults.holdSet) await faults.holdSet;
      if (faults.failSet) throw new Error("storage write failed");
      values.set(key, value);
      writes.push(`${key}=${JSON.stringify(value)}`);
    },
    remove: async (key) => { values.delete(key); },
  };
  return { storage, values, writes, faults };
}

test("the input is every pending user record after the last assistant message, in order", () => {
  const requests = [message("old-user"), message("reply", "assistant"), message("first"), message("second")];
  const stored = [userRecord("old-user", "OLD"), userRecord("reply", undefined), userRecord("first", "FIRST"), userRecord("second", "SECOND")];
  expect(partsOf(requests, stored)).toEqual([textPart("FIRST"), textPart("SECOND")]);
});

test("the result names the ids of the user records it included, in order", () => {
  const requests = [message("first"), message("sub"), message("second")];
  const stored = [userRecord("first", "FIRST"), syntheticRecord("sub", "SYNTHETIC"), userRecord("second", "SECOND")];
  expect(submittedInput(requests, stored, ["first", "second"])?.messageIDs).toEqual(["first", "second"]);
});

test("a pending user record in the slice with a stored user record is sent", () => {
  const requests = [message("m1")];
  expect(partsOf(requests, [userRecord("m1", "hello")], ["m1"])).toEqual([textPart("hello")]);
});

test("a stored user record that is not pending is not sent", () => {
  const requests = [message("m1"), message("m2")];
  const stored = [userRecord("m1", "M1"), userRecord("m2", "M2")];
  expect(partsOf(requests, stored, ["m2"])).toEqual([textPart("M2")]);
  expect(partsOf(requests, stored, [])).toEqual([]);
});

test("a pending id outside the slice is not sent", () => {
  const requests = [message("m2")];
  expect(partsOf(requests, [userRecord("m1", "M1"), userRecord("m2", "M2")], ["m1"])).toEqual([]);
});

test("a pending id whose stored record is synthetic is not sent", () => {
  const requests = [message("sub")];
  expect(partsOf(requests, [syntheticRecord("sub", "LEAK")], ["sub"])).toEqual([]);
});

test("without any assistant message the whole request is considered", () => {
  const requests = [message("a"), message("b")];
  expect(partsOf(requests, [userRecord("a", "A"), userRecord("b", "B")])).toEqual([textPart("A"), textPart("B")]);
});

test("a synthetic record after the user record is not sent", () => {
  const requests = [message("user"), message("synthetic")];
  const stored = [userRecord("user", "hello"), syntheticRecord("synthetic", "SYNTHETIC LAST")];
  expect(partsOf(requests, stored)).toEqual([textPart("hello")]);
});

test("a request whose only new message is synthetic holds no input", () => {
  const requests = [message("old", "user"), message("reply", "assistant"), message("sub")];
  const stored = [userRecord("old", "OLD"), syntheticRecord("reply", ""), syntheticRecord("sub", "LEAK")];
  expect(partsOf(requests, stored)).toEqual([]);
});

test("a compaction checkpoint and a shell record are skipped", () => {
  const requests = [message("compact"), message("shell"), message("user")];
  const stored = [
    { id: "compact", type: "compaction", summary: "local checkpoint" },
    { id: "shell", type: "shell", command: "printf x" },
    userRecord("user", "after"),
  ];
  expect(partsOf(requests, stored)).toEqual([textPart("after")]);
});

test("a request message without an id is skipped and the user message next to it is sent", () => {
  const requests = [message("user"), message(undefined)];
  expect(partsOf(requests, [userRecord("user", "hello")])).toEqual([textPart("hello")]);
});

test("a request message whose id is not in the store is skipped", () => {
  const requests = [message("missing"), message("user")];
  expect(partsOf(requests, [userRecord("user", "hello")])).toEqual([textPart("hello")]);
  expect(partsOf([message("missing")], [userRecord("other", "hello")])).toEqual([]);
});

test("a store that is not a record list makes the input unknown", () => {
  const requests = [message("user")];
  for (const stored of ["nope", 42, null, { foo: 1 }, { data: "nope" }, [userRecord("user", "x"), "garbage"], [{ type: "user" }]]) {
    expect(partsOf(requests, stored)).toBeUndefined();
  }
});

test("duplicate stored ids make the store ambiguous", () => {
  const requests = [message("user")];
  expect(partsOf(requests, [userRecord("user", "first"), userRecord("user", "second")])).toBeUndefined();
});

test("an unreadable store is unknown even with pending ids", () => {
  expect(submittedInput([message("m1")], "garbage", ["m1"])).toBeUndefined();
});

test("the store is read from the bare list or the data envelope", () => {
  const requests = [message("user")];
  const record = userRecord("user", "hello");
  expect(partsOf(requests, [record])).toEqual([textPart("hello")]);
  expect(partsOf(requests, { data: [record] })).toEqual([textPart("hello")]);
});

test("an empty user text sends nothing, and images come from data URLs and bare base64 alike", () => {
  const requests = [message("empty"), message("images")];
  const stored = [
    userRecord("empty", ""),
    userRecord("images", "look", [imageFile(`data:image/png;base64,${PNG_BASE64}`), imageFile(PNG_BASE64)]),
  ];
  expect(partsOf(requests, stored)).toEqual([
    textPart("look"),
    { kind: "image", data: PNG_BASE64, mimeType: "image/png" },
    { kind: "image", data: PNG_BASE64, mimeType: "image/png" },
  ]);
});

test("whitespace inside bare base64 is dropped", () => {
  const requests = [message("user")];
  const spaced = `${PNG_BASE64.slice(0, 20)}\n${PNG_BASE64.slice(20)}`;
  expect(partsOf(requests, [userRecord("user", undefined, [imageFile(spaced)])])).toEqual([
    { kind: "image", data: PNG_BASE64, mimeType: "image/png" },
  ]);
});

test("bare base64 must be plausible: a length that is not a multiple of four, or too short, is skipped", () => {
  const requests = [message("user")];
  const stored = [userRecord("user", undefined, [imageFile("A"), imageFile("AAAAA"), imageFile("AAA")])];
  expect(partsOf(requests, stored)).toEqual([]);
  expect(partsOf(requests, [userRecord("user", undefined, [imageFile("AAAA")])])).toEqual([
    { kind: "image", data: "AAAA", mimeType: "image/png" },
  ]);
});

test("a non-image file and an image with empty or non-base64 data are skipped", () => {
  const requests = [message("user")];
  const stored = [userRecord("user", undefined, [
    { data: "c2FtcGxl", mime: "text/plain", source: { type: "uri", uri: "file:///notes.txt" }, name: "notes.txt" },
    imageFile(""),
    imageFile("not base64!"),
    { mime: "image/png", source: { type: "inline" } },
  ])];
  expect(partsOf(requests, stored)).toEqual([]);
});

test("a data URL is an image only when it is base64 and its media type is an image", () => {
  const requests = [message("user")];
  const stored = [userRecord("user", undefined, [
    imageFile(`data:image/png,${PNG_BASE64}`),
    imageFile(`data:text/plain;base64,${PNG_BASE64}`),
    imageFile(`data:;base64,${PNG_BASE64}`, "image/png"),
    { data: `data:image/png;base64,${PNG_BASE64}`, mime: "text/plain", source: { type: "inline" } },
  ])];
  expect(partsOf(requests, stored)).toEqual([]);
});

test("a data URL whose media type differs from the record's mime is skipped, and an equal one is kept", () => {
  const requests = [message("user")];
  const url = `data:image/png;base64,${PNG_BASE64}`;
  expect(partsOf(requests, [userRecord("user", undefined, [imageFile(url, "image/jpeg")])])).toEqual([]);
  expect(partsOf(requests, [userRecord("user", undefined, [imageFile(url, "image/png")])])).toEqual([
    { kind: "image", data: PNG_BASE64, mimeType: "image/png" },
  ]);
});

test("a data URL without a record mime takes its own media type", () => {
  const requests = [message("user")];
  const stored = [userRecord("user", undefined, [{ data: `data:image/jpeg;base64,${PNG_BASE64}`, source: { type: "inline" } }])];
  expect(partsOf(requests, stored)).toEqual([{ kind: "image", data: PNG_BASE64, mimeType: "image/jpeg" }]);
});

test("a long slice forwards exactly the pending ids", () => {
  const ids = Array.from({ length: 150 }, (_, index) => `m${index + 1}`);
  const requests = ids.map((id) => message(id));
  const stored = ids.map((id) => userRecord(id, `text ${id}`));
  const forwarded = submittedInput(requests, stored, ids.slice(120))?.messageIDs;
  expect(forwarded).toEqual(ids.slice(120));
  expect(forwarded).toHaveLength(30);
});

test("the first submitted text is the first user record with text", () => {
  const stored = [
    syntheticRecord("wrapper", "SYNTHETIC FIRST"),
    userRecord("blank", ""),
    userRecord("first", "Fix the login bug"),
    userRecord("second", "Later"),
  ];
  expect(firstSubmittedText({ data: stored })).toBe("Fix the login bug");
});

test("the first submitted text is undefined without a user record or for a garbage store", () => {
  expect(firstSubmittedText([syntheticRecord("s", "only synthetic")])).toBeUndefined();
  expect(firstSubmittedText("garbage")).toBeUndefined();
  expect(firstSubmittedText([{ type: "user", text: "no id" }])).toBeUndefined();
});

const INPUT = { parts: [textPart("hello")], messageIDs: ["m1"] };

test("a registry gives an offered input back once, to its session", () => {
  const registry = createInputRegistry({ token: () => "token-1" });
  expect(registry.offer("session-a", INPUT)).toBe("token-1");
  expect(registry.take("token-1", "session-a")).toEqual(INPUT);
  expect(registry.take("token-1", "session-a")).toBeUndefined();
});

test("a token is not honored for another session and is kept for its own", () => {
  const registry = createInputRegistry({ token: () => "token-1" });
  registry.offer("session-a", INPUT);
  expect(registry.take("token-1", "session-b")).toBeUndefined();
  expect(registry.take("token-1", "session-a")).toEqual(INPUT);
});

test("each offer keeps its own token, so one session can hold several inputs", () => {
  let counter = 0;
  const registry = createInputRegistry({ token: () => `token-${++counter}` });
  registry.offer("session-a", { parts: [textPart("one")], messageIDs: [] });
  registry.offer("session-a", { parts: [textPart("two")], messageIDs: [] });
  expect(registry.take("token-1", "session-a")?.parts).toEqual([textPart("one")]);
  expect(registry.take("token-2", "session-a")?.parts).toEqual([textPart("two")]);
});

test("an unknown offer and unknown or missing tokens take nothing", () => {
  const registry = createInputRegistry({ token: () => "token-1" });
  registry.offer("session-a", undefined);
  expect(registry.take("token-1", "session-a")).toBeUndefined();
  expect(registry.take("never-offered", "session-a")).toBeUndefined();
  expect(registry.take(undefined, "session-a")).toBeUndefined();
});

test("the oldest input is dropped beyond the limit", () => {
  let counter = 0;
  const registry = createInputRegistry({ token: () => `token-${++counter}`, limit: 2 });
  registry.offer("session-a", INPUT);
  registry.offer("session-b", INPUT);
  registry.offer("session-c", INPUT);
  expect(registry.take("token-1", "session-a")).toBeUndefined();
  expect(registry.take("token-2", "session-b")).toEqual(INPUT);
  expect(registry.take("token-3", "session-c")).toEqual(INPUT);
});

test("forget drops everything held for the session only", () => {
  let counter = 0;
  const registry = createInputRegistry({ token: () => `token-${++counter}` });
  registry.offer("session-a", INPUT);
  registry.offer("session-a", INPUT);
  registry.offer("session-b", INPUT);
  registry.forget("session-a");
  expect(registry.take("token-1", "session-a")).toBeUndefined();
  expect(registry.take("token-2", "session-a")).toBeUndefined();
  expect(registry.take("token-3", "session-b")).toEqual(INPUT);
});

test("a default registry issues unique tokens", () => {
  const registry = createInputRegistry();
  const first = registry.offer("session-a", INPUT);
  const second = registry.offer("session-a", INPUT);
  expect(first).not.toBe(second);
});

test("an untracked session writes nothing when a prompt is submitted", async () => {
  const { storage, writes } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.submitted("s1", "m1");
  expect(writes).toEqual([]);
  expect(await outbox.pending("s1")).toEqual(["m1"]);
});

test("track creates the key, and later submissions are written to it", async () => {
  const { storage, values } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  expect(values.get(OUTBOX_KEY)).toEqual([]);
  await outbox.submitted("s1", "m1");
  expect(values.get(OUTBOX_KEY)).toEqual(["m1"]);
});

test("a new outbox over the same storage sees tracked sessions and not untracked ones", async () => {
  const { storage } = memoryStorage();
  const first = createOutbox(storage);
  await first.track("s1");
  await first.submitted("s1", "m1");
  await first.submitted("s2", "m2");
  const second = createOutbox(storage);
  expect(await second.pending("s1")).toEqual(["m1"]);
  expect(await second.pending("s2")).toEqual([]);
});

test("a rejected read rejects pending, and the next call reads again", async () => {
  const { storage, faults } = memoryStorage({ [OUTBOX_KEY]: ["m1"] });
  const outbox = createOutbox(storage);
  faults.failGet = true;
  await expect(outbox.pending("s1")).rejects.toThrow("storage read failed");
  faults.failGet = false;
  expect(await outbox.pending("s1")).toEqual(["m1"]);
});

test("a stored value that is not an array of non-empty strings counts as empty", async () => {
  for (const stored of [{}, ["", "m"], [7], "m1"]) {
    const { storage } = memoryStorage({ [OUTBOX_KEY]: stored });
    expect(await createOutbox(storage).pending("s1")).toEqual([]);
  }
});

test("handedOver rejects on a failed write and leaves the ids pending, also in a fresh outbox", async () => {
  const { storage, faults } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  await outbox.submitted("s1", "m1");
  await outbox.submitted("s1", "m2");
  faults.failSet = true;
  await expect(outbox.handedOver("s1", ["m1"])).rejects.toThrow("storage write failed");
  expect(await outbox.pending("s1")).toEqual(["m1", "m2"]);
  expect(await createOutbox(storage).pending("s1")).toEqual(["m1", "m2"]);
});

test("handedOver removes the handed ids once the write succeeds", async () => {
  const { storage, values } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  await outbox.submitted("s1", "m1");
  await outbox.submitted("s1", "m2");
  await outbox.handedOver("s1", ["m1"]);
  expect(await outbox.pending("s1")).toEqual(["m2"]);
  expect(values.get(OUTBOX_KEY)).toEqual(["m2"]);
});

test("the id limit drops the oldest id", async () => {
  const { storage } = memoryStorage();
  const outbox = createOutbox(storage, { idLimit: 3 });
  for (const id of ["m1", "m2", "m3", "m4", "m5"]) await outbox.submitted("s1", id);
  expect(await outbox.pending("s1")).toEqual(["m3", "m4", "m5"]);
});

test("a failed write on submission is swallowed and memory keeps the id", async () => {
  const { storage, faults } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  faults.failSet = true;
  await expect(outbox.submitted("s1", "m1")).resolves.toBeUndefined();
  expect(await outbox.pending("s1")).toEqual(["m1"]);
});

test("writes for one session run in order, so a handedOver behind submissions ends with the right array", async () => {
  const { storage, values, faults } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  let release = (): void => undefined;
  faults.holdSet = new Promise<void>((resolve) => { release = resolve; });
  const first = outbox.submitted("s1", "m1");
  const second = outbox.submitted("s1", "m2");
  const handed = outbox.handedOver("s1", ["m1"]);
  release();
  await Promise.all([first, second, handed]);
  expect(values.get(OUTBOX_KEY)).toEqual(["m2"]);
  expect(await outbox.pending("s1")).toEqual(["m2"]);
});

test("the session limit evicts the least recently used untracked session first", async () => {
  const { storage } = memoryStorage();
  const outbox = createOutbox(storage, { sessionLimit: 2 });
  await outbox.track("s1");
  await outbox.submitted("s2", "x");
  await outbox.submitted("s3", "y");
  expect(await outbox.pending("s3")).toEqual(["y"]);
  expect(await outbox.pending("s2")).toEqual([]);
});

test("forget removes the key and the memory", async () => {
  const { storage, values } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  await outbox.submitted("s1", "m1");
  await outbox.forget("s1");
  expect(values.has(OUTBOX_KEY)).toBe(false);
  expect(await outbox.pending("s1")).toEqual([]);
});

test("two outboxes over one storage: a stale snapshot cannot resurrect a handed-over message", async () => {
  const { storage, values } = memoryStorage();
  const a = createOutbox(storage);
  await a.track("s1");
  await a.submitted("s1", "M");
  const b = createOutbox(storage);
  expect(await b.pending("s1")).toEqual(["M"]);
  await b.handedOver("s1", ["M"]);
  expect(values.get(OUTBOX_KEY)).toEqual([]);
  await a.submitted("s1", "N");
  expect(values.get(OUTBOX_KEY)).toEqual(["N"]);
  expect(await a.pending("s1")).toEqual(["N"]);
});

test("a failed final mode check restores only unsent messages before newer submissions", async () => {
  const { storage } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  await outbox.submitted("s1", "first");
  const restore = await outbox.handedOver("s1", ["first"]);
  await outbox.submitted("s1", "later");
  await restore();
  expect(await createOutbox(storage).pending("s1")).toEqual(["first", "later"]);
  const stale = await outbox.handedOver("s1", ["first"]);
  await outbox.clear("s1");
  await stale();
  expect(await outbox.pending("s1")).toEqual([]);
});

test("rollback restores an evicted session alongside later stored submissions", async () => {
  const { storage } = memoryStorage();
  const outbox = createOutbox(storage, { sessionLimit: 1 });
  await outbox.track("s1");
  await outbox.submitted("s1", "first");
  const restore = await outbox.handedOver("s1", ["first"]);
  await outbox.track("s2");
  await createOutbox(storage).submitted("s1", "later");
  await restore();
  expect(await createOutbox(storage).pending("s1")).toEqual(["first", "later"]);
});

test("clear and forget invalidate rollback after eviction", async () => {
  for (const action of ["clear", "forget"] as const) {
    const { storage } = memoryStorage();
    const outbox = createOutbox(storage, { sessionLimit: 1 });
    await outbox.track("s1");
    await outbox.submitted("s1", "first");
    const restore = await outbox.handedOver("s1", ["first"]);
    await outbox.submitted("s1", "later");
    await outbox.track("s2");
    await outbox[action]("s1");
    await restore();
    expect(await outbox.pending("s1")).toEqual([]);
  }
});

test("a newer handover invalidates an evicted rollback", async () => {
  const { storage } = memoryStorage();
  const outbox = createOutbox(storage, { sessionLimit: 1 });
  await outbox.track("s1");
  await outbox.submitted("s1", "first");
  const stale = await outbox.handedOver("s1", ["first"]);
  await outbox.track("s2");
  await outbox.submitted("s1", "later");
  const restore = await outbox.handedOver("s1", ["later"]);
  await stale();
  await restore();
  expect(await outbox.pending("s1")).toEqual(["later"]);
});

test("a handedOver of an id that is already gone rejects without writing", async () => {
  const { storage, writes } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  await outbox.submitted("s1", "M");
  await outbox.handedOver("s1", ["M"]);
  const before = writes.length;
  await expect(outbox.handedOver("s1", ["M"])).rejects.toThrow();
  expect(writes).toHaveLength(before);
});

test("a handedOver with one stale id among two rejects and leaves the stored list as it was", async () => {
  const { storage, values, writes } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  await outbox.submitted("s1", "M1");
  await outbox.submitted("s1", "M2");
  const before = writes.length;
  await expect(outbox.handedOver("s1", ["M1", "X"])).rejects.toThrow();
  expect(values.get(OUTBOX_KEY)).toEqual(["M1", "M2"]);
  expect(writes).toHaveLength(before);
});

test("an instance that never saw the session reads another instance's notes after track", async () => {
  const { storage } = memoryStorage();
  const a = createOutbox(storage);
  await a.track("s1");
  await a.submitted("s1", "M");
  const b = createOutbox(storage);
  await b.track("s1");
  expect(await b.pending("s1")).toEqual(["M"]);
});

test("track merges the notes an instance holds in memory with the stored list", async () => {
  const { storage, values } = memoryStorage();
  const a = createOutbox(storage);
  await a.submitted("s1", "N");
  const b = createOutbox(storage);
  await b.track("s1");
  await b.submitted("s1", "M");
  await a.track("s1");
  expect(values.get(OUTBOX_KEY)).toEqual(["M", "N"]);
  expect(await a.pending("s1")).toEqual(["M", "N"]);
});

test("a stored list is read again on every pending call, so a removal elsewhere is seen", async () => {
  const { storage, values } = memoryStorage();
  const a = createOutbox(storage);
  await a.track("s1");
  await a.submitted("s1", "M");
  values.set(OUTBOX_KEY, []);
  expect(await a.pending("s1")).toEqual([]);
});

test("clear empties a tracked session's list in memory and in storage", async () => {
  const { storage, values } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  await outbox.submitted("s1", "M");
  await outbox.clear("s1");
  expect(values.get(OUTBOX_KEY)).toEqual([]);
  expect(await outbox.pending("s1")).toEqual([]);
});

test("clear on an untracked session empties memory and writes nothing", async () => {
  const { storage, writes } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.submitted("s1", "M");
  await outbox.clear("s1");
  expect(writes).toEqual([]);
  expect(await outbox.pending("s1")).toEqual([]);
});

test("clear never rejects, even when the write fails", async () => {
  const { storage, faults } = memoryStorage();
  const outbox = createOutbox(storage);
  await outbox.track("s1");
  faults.failSet = true;
  await expect(outbox.clear("s1")).resolves.toBeUndefined();
});

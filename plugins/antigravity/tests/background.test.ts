import { expect, test } from "bun:test";
import { backgroundDelivery } from "../src/plugin/background.js";
import type { RequestMessage } from "../src/plugin/user-input.js";

const symbol = Symbol.for("@opencode/plugin/background-delivery");
type RecordValue = { id: string; type: string; text: string; metadata: { source: string; childID?: string } };
const record = (id: string, source = "subagent"): RecordValue => ({ id, type: "synthetic", text: `result ${id}`, metadata: { source, childID: "same-child" } });
const message = (item: RecordValue): RequestMessage => ({ id: item.id, role: "user", content: [{ type: "text", text: item.text }] });
function authorized(messages: RequestMessage[], accepted: readonly string[]) {
  const remaining = new Set(accepted);
  Object.defineProperty(messages, symbol, { value: (mode: string, records: readonly { id: string }[]) => {
    const ids = records.filter((item) => remaining.has(item.id)).map((item) => item.id);
    if (mode === "claim" && ids.length === records.length) ids.forEach((id) => remaining.delete(id));
    return mode === "claim" && ids.length !== records.length ? [] : ids;
  } });
  return messages;
}
function deliver(messages: RequestMessage[], records: unknown) {
  return backgroundDelivery(messages, records, { [symbol]: Reflect.get(messages, symbol) });
}

test("delivers two same-child results in request order and claims them once", () => {
  const first = record("one");
  const second = record("two");
  const messages = authorized([message(first), message(second)], ["one", "two"]);
  const delivery = deliver(messages, [first, second]);
  expect(delivery?.ids).toEqual(["one", "two"]);
  expect(JSON.parse(delivery!.resource).results).toEqual([
    { id: "one", text: "result one", metadata: first.metadata },
    { id: "two", text: "result two", metadata: second.metadata },
  ]);
  expect(delivery?.claim()).toBe(true);
  expect(delivery?.claim()).toBe(false);
  expect(deliver(messages, [first, second])).toBeUndefined();
});

test("rejects missing provenance, altered text, duplicates, ordering changes and unrelated sources", () => {
  const a = record("a");
  const b = record("b");
  expect(deliver([message(a)], [a])).toBeUndefined();
  expect(backgroundDelivery(authorized([message(a)], ["a"]), [a], {})).toBeUndefined();
  expect(deliver(authorized([{ ...message(a), content: [{ type: "text", text: "changed" }] }], ["a"]), [a])).toBeUndefined();
  expect(deliver(authorized([message(a), message(a)], ["a"]), [a])).toBeUndefined();
  expect(deliver(authorized([message(a)], ["a"]), [a, a])).toBeUndefined();
  expect(deliver(authorized([message(b), message(a)], ["a", "b"]), [a, b])).toBeUndefined();
  const other = record("other", "automation");
  expect(deliver(authorized([message(other)], ["other"]), [other])).toBeUndefined();
  expect(deliver(authorized([message(a)], []), [a])).toBeUndefined();
});

test.each(["shell", "codemode"])("only status and identifiers travel for arbitrary %s output", source => {
  const item = { ...record("job", source), text: "AWS_SECRET_ACCESS_KEY=opaque-value", metadata: { source, state: "completed", jobID: "job", other: "opaque-value" } };
  const delivery = deliver(authorized([message(item)], ["job"]), [item]);
  expect(delivery?.resource).toContain("completed");
  expect(delivery?.resource).not.toContain("opaque-value");
  expect(delivery?.claim()).toBe(true);
});

test("accepts shell and codemode and excludes history before the last assistant", () => {
  const old = record("old");
  const shell = record("shell", "shell");
  const code = record("code", "codemode");
  const messages = authorized([message(old), { role: "assistant" }, message(shell), message(code)], ["old", "shell", "code"]);
  expect(deliver(messages, { data: [old, shell, code] })?.ids).toEqual(["shell", "code"]);
});

test("a later notice from the same child can be delivered after the first was claimed", () => {
  const first = record("first");
  const second = record("second");
  const initial = authorized([message(first)], ["first"]);
  expect(deliver(initial, [first])?.claim()).toBe(true);
  const followup = authorized([message(first), { role: "assistant" }, message(second)], ["second"]);
  const delivery = deliver(followup, [first, second]);
  expect(delivery?.ids).toEqual(["second"]);
  expect(delivery?.claim()).toBe(true);
});

test("only host-verified results enter the resource and a partial claim fails", () => {
  const first = record("first");
  const second = record("second");
  const event = { [symbol]: (mode: string) => mode === "verify" ? ["second"] : [] };
  const delivery = backgroundDelivery([message(first), message(second)], [first, second], event);
  expect(delivery?.ids).toEqual(["second"]);
  expect(JSON.parse(delivery!.resource).results.map((item: { id: string }) => item.id)).toEqual(["second"]);
  expect(delivery?.claim()).toBe(false);
});

test("malformed and unverified notices do not block a verified notice", () => {
  const genuine = record("genuine");
  const malformed = record("malformed");
  const unverified = record("unverified");
  const messages = authorized([
    message(unverified),
    { ...message(malformed), content: [{ type: "text", text: "changed" }] },
    message(genuine),
  ], ["genuine"]);
  const delivery = deliver(messages, [genuine, { type: "synthetic", metadata: { source: "shell" } }, malformed, unverified]);
  expect(delivery?.ids).toEqual(["genuine"]);
  expect(delivery?.claim()).toBe(true);
});

test("hidden notices are excluded and sensitive output is withheld", () => {
  const hidden = { ...record("hidden"), hidden: true };
  const hiddenMetadata = { ...record("metadata"), metadata: { source: "shell", hidden: true } };
  const secret = { ...record("secret"), text: "api_key=supersecret" };
  const messages = authorized([message(hidden), message(hiddenMetadata), message(secret)], ["hidden", "metadata", "secret"]);
  const delivery = deliver(messages, [hidden, hiddenMetadata, secret]);
  expect(delivery?.ids).toEqual(["secret"]);
  const resource = JSON.parse(delivery!.resource);
  expect(delivery!.resource).not.toContain("supersecret");
  expect(resource.results[0].text).toMatch(/withheld/i);
  expect(delivery?.claim()).toBe(true);
});

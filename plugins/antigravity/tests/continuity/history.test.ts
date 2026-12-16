import { expect, test } from "bun:test";
import { historyResource } from "../../src/plugin/continuity/history.js";

const records = [
  { id: "u1", type: "user", text: "A previous question" },
  { id: "a1", type: "assistant", finish: "stop", content: [{ type: "text", text: "A previous answer" }] },
];
const messages = [
  { id: "older", role: "user", content: [{ type: "text", text: "Outside the gap" }] },
  { id: "u1", role: "user", content: [{ type: "text", text: "A previous question" }] },
  { id: "a1", role: "assistant", content: [{ type: "text", text: "A previous answer" }] },
  { id: "current", role: "user", content: [{ type: "text", text: "Current submission" }] },
];

test("serializes only the matched historical conversation with role labels and a historical warning", () => {
  const resource = historyResource(records, messages, 4096);
  expect(resource).toBeDefined();
  const json = JSON.parse(resource!);
  const serialized = JSON.stringify(json);
  expect(serialized).toContain("A previous question");
  expect(serialized).toContain("A previous answer");
  expect(serialized).toContain("user");
  expect(serialized).toContain("assistant");
  expect(serialized.toLowerCase()).toContain("histor");
  expect(serialized).not.toContain("Outside the gap");
  expect(serialized).not.toContain("Current submission");
});

test("returns no resource for an empty gap", () => {
  expect(historyResource([], messages, 4096)).toBeUndefined();
});

test("refuses changed text, missing IDs, duplicate IDs and reversed order", () => {
  expect(() => historyResource(records, [{ ...messages[1]!, content: [{ type: "text", text: "changed" }] }, messages[2]!], 4096)).toThrow();
  expect(() => historyResource(records, [messages[1]!], 4096)).toThrow();
  expect(() => historyResource(records, [messages[1]!, messages[1]!, messages[2]!], 4096)).toThrow();
  expect(() => historyResource(records, [messages[2]!, messages[1]!], 4096)).toThrow();
  expect(() => historyResource(records, [messages[1]!, { id: "missing", role: "user", content: [{ type: "text", text: "omitted" }] }, messages[2]!], 4096)).toThrow();
});

test("refuses incomplete assistant turns and compaction", () => {
  expect(() => historyResource([
    records[0], { ...records[1], finish: "length" }, { ...records[0], id: "u2" }, { ...records[1], id: "a2" },
  ], [messages[1]!, messages[2]!, { ...messages[1]!, id: "u2" }, { ...messages[2]!, id: "a2" }], 4096)).toThrow();
  expect(() => historyResource([records[0], { ...records[1], finish: undefined }], messages, 4096)).toThrow();
  expect(() => historyResource([records[0]], messages, 4096)).toThrow();
  expect(() => historyResource([records[0], { ...records[1], finish: "tool-calls" }], messages, 4096)).toThrow();
  expect(() => historyResource([{ id: "c", type: "compaction", status: "completed", summary: "private summary" }], [], 4096)).toThrow();
});

test.each(["skill", "openchamber_render", "openchamber_secret"])("does not share results of %s", name => {
  const content = [{ type: "text", text: "private instructions" }];
  const assistant = { ...records[1], content: [
    { type: "tool", id: "c", name, state: { status: "completed", content } },
    { type: "text", text: "done" },
  ] };
  const result = historyResource([records[0], assistant], [
    messages[1]!,
    { role: "assistant", id: "a1", content: [{ type: "tool-call", id: "c", name }, { type: "text", text: "done" }] },
    { role: "tool", content: [{ type: "tool-result", id: "c", name, result: { type: "content", value: content } }] },
  ], 4096);
  expect(result).not.toContain("private instructions");
});

test("omits hidden assistant text", () => {
  const stored = [records[0], { ...records[1], content: [{ type: "text", text: "hidden", hidden: true }, { type: "text", text: "visible" }] }];
  const request = [messages[1]!, { id: "a1", role: "assistant", content: [{ type: "text", text: "hidden", hidden: true }, { type: "text", text: "visible" }] }];
  const result = historyResource(stored, request, 4096)!;
  expect(result).toContain("visible");
  expect(result).not.toContain("hidden");
});

test("refuses a resource over its UTF-8 byte limit", () => {
  expect(() => historyResource(records, messages, 1)).toThrow();
});

test("ignores selector records and refuses incomplete tools", () => {
  expect(historyResource([{ id: "m", type: "model-switched" }, { id: "g", type: "agent-switched" }, { id: "i", type: "idle" }], [], 4096)).toBeUndefined();
  const incomplete = [{ ...records[1], content: [{ type: "tool", id: "c", name: "read", state: { status: "running", input: {} } }] }];
  expect(() => historyResource(incomplete, [{ id: "a1", role: "assistant", content: [{ type: "tool-call", id: "c", name: "read", input: {} }] }], 4096)).toThrow();
});

test("refuses secret-looking visible content instead of sending or truncating it", () => {
  const secret = "api_key=sk-abcdefghijklmnopqrstuvwxyz012345";
  expect(() => historyResource(
    [{ id: "u", type: "user", text: secret }, records[1]],
    [{ id: "u", role: "user", content: [{ type: "text", text: secret }] }, messages[2]!],
    4096,
  )).toThrow();
});

test("omits synthetic submissions, attachment bodies, reasoning and tool arguments", () => {
  const stored = [
    { id: "u", type: "user", text: "visible", files: [{ data: "ATTACHMENT_SECRET", mime: "text/plain" }] },
    { id: "s", type: "synthetic", text: "SYNTHETIC_SECRET" },
    { id: "a", type: "assistant", finish: "stop", content: [
      { type: "reasoning", text: "REASONING_SECRET" },
      { type: "text", text: "answer" },
    ] },
  ];
  const request = [
    { id: "u", role: "user", content: [{ type: "text", text: "visible" }, { type: "text", text: "\n\nAttached file: secret\n\nATTACHMENT_SECRET" }] },
    { id: "s", role: "user", content: [{ type: "text", text: "SYNTHETIC_SECRET" }] },
    { id: "a", role: "assistant", content: [{ type: "reasoning", text: "REASONING_SECRET" }, { type: "text", text: "answer" }] },
  ];
  const resource = historyResource(stored, request, 4096)!;
  expect(resource).toContain("visible");
  expect(resource).toContain("answer");
  expect(resource).not.toContain("ATTACHMENT_SECRET");
  expect(resource).not.toContain("SYNTHETIC_SECRET");
  expect(resource).not.toContain("REASONING_SECRET");
});

test("excludes private file contents even when the read is visible", () => {
  const text = "AWS_SECRET_ACCESS_KEY=fixture";
  const content = [{ type: "text", text }];
  const input = { path: ".env" };
  const tool = { id: "c", name: "read" };
  const assistant = { ...records[1], content: [
    { type: "tool", ...tool, state: { status: "completed", input, content } },
  ] };
  const result = historyResource([records[0], assistant], [
    messages[1]!, { role: "assistant", id: "a1", content: [{ type: "tool-call", ...tool, input }] },
    { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "content", value: content } }] },
  ], 4096);
  expect(result).not.toContain(text);
});

test("includes a matching completed tool result without its input", () => {
  const text = "b940bfe8-ffae-4567-aa76-43d170f4d60b";
  const input = { command: "uuidgen", description: "ARGUMENT_SECRET" };
  const stored = [
    records[0],
    { id: "a1", type: "assistant", finish: "stop", content: [
      { type: "tool", id: "call1", name: "shell", time: {}, state: { status: "completed", input, content: [{ type: "text", text }] } },
      { type: "text", text: "done" },
    ] },
  ];
  const request = [
    messages[1]!,
    { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "call1", name: "shell", input }, { type: "text", text: "done" }] },
    { role: "tool", content: [{ type: "tool-result", id: "call1", name: "shell", result: { type: "text", value: text } }] },
  ];
  const resource = historyResource(stored, request, 4096)!;
  expect(resource).toContain(text);
  expect(resource).not.toContain("ARGUMENT_SECRET");
  const changed = [request[0]!, request[1]!, { role: "tool", content: [{ type: "tool-result", id: "call1", name: "shell", result: { type: "text", value: "changed" } }] }];
  expect(() => historyResource(stored, changed, 4096)).toThrow();
});

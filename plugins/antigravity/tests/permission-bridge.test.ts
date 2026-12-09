import { expect, test } from "bun:test";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { createPermissionBridge } from "../src/plugin/permission-bridge.js";
import type { PluginContext } from "../src/plugin/host.js";
import { TurnDeclined } from "../src/plugin/types.js";

const paths = { directory: "/project", projectDirectory: "/project", home: "/home" };
const context = { paths, shell: "/bin/sh", rules: async () => [] };
const request: RequestPermissionRequest = { sessionId: "acp", toolCall: { toolCallId: "tool", kind: "read", title: "Read", rawInput: { Path: "/outside/file" } }, options: [] };
const input = { sessionID: "session", agent: "build", request };
const tokenKey = "openchamberAntigravityRequest";
type Permission = PluginContext["permission"];
function fake(overrides: Partial<Permission> = {}): Permission {
  return { async assert() {}, async list() { return []; }, async reply() {}, ...overrides };
}
function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("asserts external and action checks in order with distinct tokens", async () => {
  const inputs: unknown[] = [];
  let sequence = 0;
  const ask = createPermissionBridge(fake({ async assert(value) { inputs.push(value); } }), context, { token: () => `token${++sequence}` });
  expect(await ask(input, new AbortController().signal)).toBe("allowed");
  expect(inputs).toEqual([
    { sessionID: "session", agent: "build", action: "external_directory", resources: ["/outside/*"], save: ["/outside/*"], metadata: { filepath: "/outside/file", parentDir: "/outside", [tokenKey]: "token1" } },
    { sessionID: "session", agent: "build", action: "read", resources: ["/outside/file"], save: ["*"], metadata: { title: "Read", kind: "read", rawInput: { Path: "/outside/file" }, [tokenKey]: "token2" } },
  ]);
});

test("a denied first check prevents the second", async () => {
  let count = 0;
  const ask = createPermissionBridge(fake({ async assert() { count++; throw { _tag: "Tool.Error" }; } }), context);
  expect(await ask(input, new AbortController().signal)).toBe("denied");
  expect(count).toBe(1);
});

test("only a corrected Tool.Error returns typed feedback and stops the plan", async () => {
  for (const cause of [{ _tag: "Permission.CorrectedError", feedback: "exact\ntext" }, { name: "Permission.CorrectedError" }]) {
    let count = 0;
    const ask = createPermissionBridge(fake({ async assert() { count++; throw { _tag: "Tool.Error", message: "fallback", error: cause }; } }), context);
    expect(await ask(input, new AbortController().signal)).toEqual({ feedback: "feedback" in cause ? "exact\ntext" : "fallback" });
    expect(count).toBe(1);
  }
  for (const cause of [{ _tag: "Permission.BlockedError", reason: "not typed" }, new Error("other")]) {
    const ask = createPermissionBridge(fake({ async assert() { throw { name: "Tool.Error", message: "not typed", error: cause }; } }), context);
    expect(await ask(input, new AbortController().signal)).toBe("denied");
  }
});

test("a decline on the second check ends the turn", async () => {
  let count = 0;
  const ask = createPermissionBridge(fake({ async assert() { if (++count === 2) throw { name: "Permission.DeclinedError" }; } }), context);
  await expect(ask(input, new AbortController().signal)).rejects.toBeInstanceOf(TurnDeclined);
});

test("fallback assertions omit save and retain the failure reason", async () => {
  const inputs: Parameters<Permission["assert"]>[0][] = [];
  const opaque = { ...input, request: { ...request, toolCall: { toolCallId: "tool", kind: "execute" as const, title: "Run", rawInput: { CommandLine: "echo '" } } } };
  const ask = createPermissionBridge(fake({ async assert(value) { inputs.push(value); } }), context, { token: () => "token" });
  expect(await ask(opaque, new AbortController().signal)).toBe("allowed");
  expect(inputs).toEqual([
    { sessionID: "session", agent: "build", action: "external_directory", resources: ["*"], metadata: { [tokenKey]: "token" } },
    { sessionID: "session", agent: "build", action: "shell", resources: ["echo '"], metadata: { title: "Run", kind: "execute", rawInput: { CommandLine: "echo '" }, reason: "unterminated-quote", [tokenKey]: "token" } },
  ]);
});

test("unexpected assertion errors propagate", async () => {
  const failure = new Error("failure");
  const ask = createPermissionBridge(fake({ async assert() { throw failure; } }), context);
  await expect(ask(input, new AbortController().signal)).rejects.toBe(failure);
});

test("an aborted plan cannot start an assertion", async () => {
  const wait = deferred();
  let assertions = 0;
  const opaque = { ...input, request: { ...request, toolCall: { toolCallId: "tool", kind: "execute" as const, rawInput: { CommandLine: "echo '" } } } };
  const ask = createPermissionBridge(fake({ async assert() { assertions++; } }), { ...context, rules: async () => { await wait.promise; return []; } });
  const controller = new AbortController();
  const result = ask(opaque, controller.signal);
  controller.abort();
  wait.resolve();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(assertions).toBe(0);
});

test("abort retries cleanup until the pending request appears", async () => {
  const pending = deferred();
  const entered = deferred();
  let looks = 0;
  let delays = 0;
  const replies: unknown[] = [];
  const permission = fake({
    assert: async () => { entered.resolve(); await pending.promise; },
    list: async () => ++looks === 3 ? [{ id: "mine", sessionID: "session", action: "read", resources: [], metadata: { [tokenKey]: "token" } }] : [],
    reply: async (value) => { replies.push(value); },
  });
  const controller = new AbortController();
  const result = createPermissionBridge(permission, context, { token: () => "token", delay: async () => { delays++; } })(input, controller.signal);
  await entered.promise;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(looks).toBe(3);
  expect(delays).toBe(2);
  expect(replies).toEqual([{ sessionID: "session", requestID: "mine", decision: "once" }]);
  pending.resolve();
});

test("cleanup stops after five failed list reads", async () => {
  const pending = deferred();
  const entered = deferred();
  let looks = 0;
  let delays = 0;
  const controller = new AbortController();
  const ask = createPermissionBridge(fake({
    assert: async () => { entered.resolve(); await pending.promise; },
    list: async () => { looks++; throw new Error("unavailable"); },
  }), context, { delay: async () => { delays++; } });
  const result = ask(input, controller.signal);
  await entered.promise;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(looks).toBe(5);
  expect(delays).toBe(4);
  pending.resolve();
});

test("cleanup tolerates a failed reply and a late assertion rejection", async () => {
  const pending = deferred();
  const entered = deferred();
  const controller = new AbortController();
  const ask = createPermissionBridge(fake({
    assert: async () => { entered.resolve(); await pending.promise; },
    list: async () => [{ id: "mine", sessionID: "session", action: "read", resources: [], metadata: { [tokenKey]: "token" } }],
    reply: async () => { throw new Error("unavailable"); },
  }), context, { token: () => "token" });
  const result = ask(input, controller.signal);
  await entered.promise;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  pending.reject(new Error("late"));
});

test("aborting the second check cleans up only its token", async () => {
  const pending = deferred();
  const entered = deferred();
  const replies: unknown[] = [];
  let count = 0;
  const permission = fake({
    assert: async () => { if (++count === 2) { entered.resolve(); await pending.promise; } },
    list: async () => [
      { id: "first", sessionID: "session", action: "read", resources: [], metadata: { [tokenKey]: "token1" } },
      { id: "second", sessionID: "session", action: "read", resources: [], metadata: { [tokenKey]: "token2" } },
    ],
    reply: async (value) => { replies.push(value); },
  });
  let sequence = 0;
  const controller = new AbortController();
  const result = createPermissionBridge(permission, context, { token: () => `token${++sequence}` })(input, controller.signal);
  await entered.promise;
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(replies).toEqual([{ sessionID: "session", requestID: "second", decision: "once" }]);
  pending.reject(new Error("late"));
});

test("refused and failed plans do not assert", async () => {
  let count = 0;
  const warnings: string[] = [];
  const permission = fake({ async assert() { count++; } });
  const opaque = { ...input, request: { ...request, toolCall: { toolCallId: "tool", kind: "execute" as const, rawInput: { CommandLine: "echo '" } } } };
  const deny = { ...context, rules: async () => [{ action: "shell", resource: "*", effect: "deny" as const }] };
  expect(await createPermissionBridge(permission, deny, { warn: (message) => warnings.push(message) })(opaque, new AbortController().signal)).toBe("denied");
  const broken = { ...input, request: { ...request, toolCall: { ...request.toolCall, rawInput: { Path: "/outside/\0" } } } };
  expect(await createPermissionBridge(permission, context, { warn: (message) => warnings.push(message) })(broken, new AbortController().signal)).toBe("denied");
  expect(count).toBe(0);
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("unterminated-quote");
  expect(warnings[1]).toContain("TypeError");
  expect(warnings.join(" ")).not.toContain("/outside/");
});

test("passes the OpenCode session ID to the policy reader for opaque commands", async () => {
  let assertions = 0;
  const opaque = { ...input, request: { ...request, toolCall: { toolCallId: "tool", kind: "execute" as const, rawInput: { CommandLine: "echo '" } } } };
  const ask = createPermissionBridge(fake({ async assert() { assertions++; } }), {
    ...context, rules: async (agent, sessionID) => {
      expect(agent).toBe("build");
      expect(sessionID).toBe("session");
      return [{ action: "shell", resource: "*", effect: "deny" }];
    },
  });
  expect(await ask(opaque, new AbortController().signal)).toBe("denied");
  expect(assertions).toBe(0);
});

test("unknown searches and fetches warn and deny without assertions", async () => {
  for (const [kind, action] of [["search", "grep"], ["fetch", "webfetch"]] as const) {
    for (const policy of ["allow", "ask", "empty"] as const) {
      const warnings: string[] = [];
      let assertions = 0;
      let reads = 0;
      const ask = createPermissionBridge(fake({ async assert() { assertions++; } }), {
        ...context, rules: async () => {
          reads++;
          return policy === "empty" ? [] : [
            { action, resource: "*", effect: "allow" as const },
            ...(policy === "ask" ? [{ action, resource: "secret*", effect: "ask" as const }] : []),
          ];
        },
      }, { warn: (message) => warnings.push(message) });
      const unknown = { ...input, request: { ...request, toolCall: { toolCallId: "tool", kind, title: "secret title" } } };
      expect(await ask(unknown, new AbortController().signal)).toBe("denied");
      expect(assertions).toBe(0);
      expect(reads).toBe(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(kind);
      expect(warnings[0]).toContain(kind === "search" ? "search term" : "URL");
      expect(warnings[0]).not.toContain("secret");
    }
  }
});

test("URL-shaped targets deny without policy reads or assertions and log no request content", async () => {
  const calls: RequestPermissionRequest["toolCall"][] = [
    { toolCallId: "tool", kind: "other", locations: [{ path: "https://example.com/private" }] },
    { toolCallId: "tool", kind: "read", rawInput: { Path: "https://example.com/private" } },
    { toolCallId: "tool", kind: "execute", locations: [{ path: "https://example.com/private" }], rawInput: { CommandLine: "echo '" } },
  ];
  let reads = 0;
  let assertions = 0;
  const warnings: string[] = [];
  const ask = createPermissionBridge(fake({ async assert() { assertions++; } }), {
    ...context, rules: async () => { reads++; return []; },
  }, { warn: (message) => warnings.push(message) });
  for (const toolCall of calls) {
    expect(await ask({ ...input, request: { ...request, toolCall } }, new AbortController().signal)).toBe("denied");
  }
  expect(reads).toBe(0);
  expect(assertions).toBe(0);
  expect(warnings).toHaveLength(3);
  for (const warning of warnings) {
    expect(warning).toContain("not a file path");
    expect(warning).not.toContain("example.com");
  }
});

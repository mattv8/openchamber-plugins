import { expect, test } from "bun:test";
import { createPermissionBridge } from "../src/plugin/permission-bridge.js";
import type { PluginContext } from "../src/plugin/host.js";
import { TurnDeclined } from "../src/plugin/types.js";

type Permission = PluginContext["permission"];
const tokenKey = "openchamberAntigravityRequest";
const context = { paths: { directory: "/project", projectDirectory: "/project", home: "/home" }, shell: "/bin/sh", rules: async () => [] };
const request = { sessionID: "session", agent: "build", request: { sessionId: "acp", toolCall: { toolCallId: "t", kind: "edit" as const }, options: [] } };
const metadata = { title: "Edit" };
const fake = (overrides: Partial<Permission> = {}): Permission => ({ assert: async () => {}, list: async () => [], reply: async () => {}, ...overrides });
const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const pendingItem = (id: string, token: string, sessionID = "session") => ({ id, sessionID, action: "edit", resources: ["a", "b"], metadata: { [tokenKey]: token } });
function bridge(permission: Permission, options: { token?: () => string; delay?: (ms: number) => Promise<void>; metadata?: Record<string, unknown> } = {}) {
  return createPermissionBridge(permission, context, {
    ...(options.token ? { token: options.token } : {}),
    ...(options.delay ? { delay: options.delay } : {}),
    plan: async () => ({ kind: "checks", checks: [{ action: "edit", resources: ["a", "b"], save: ["a", "b"], metadata: options.metadata ?? metadata }] }),
  });
}

test("forwards inputs with unique metadata tokens and the required agent", async () => {
  const inputs: unknown[] = [];
  let sequence = 0;
  const ask = bridge(fake({ async assert(input) { inputs.push(input); } }), { token: () => `token${++sequence}` });
  expect(await ask(request, new AbortController().signal)).toBe("allowed");
  expect(await ask({ ...request, agent: "other" }, new AbortController().signal)).toBe("allowed");
  expect(inputs).toEqual([
    { sessionID: "session", agent: "build", action: "edit", resources: ["a", "b"], save: ["a", "b"], metadata: { title: "Edit", [tokenKey]: "token1" } },
    { sessionID: "session", agent: "other", action: "edit", resources: ["a", "b"], save: ["a", "b"], metadata: { title: "Edit", [tokenKey]: "token2" } },
  ]);
});

test("preserves metadata when the token key already exists", async () => {
  let actual: Record<string, unknown> | undefined;
  const ask = bridge(fake({ async assert(input) { actual = input.metadata; } }), { metadata: { [tokenKey]: "user" }, token: () => "token" });
  await ask(request, new AbortController().signal);
  expect(actual?.[tokenKey]).toBe("user");
  expect(actual?.[`${tokenKey}_`]).toBe("token");
});

test("maps Tool.Error tag or name to denied", async () => {
  for (const error of [{ _tag: "Tool.Error" }, { name: "Tool.Error" }]) {
    expect(await bridge(fake({ async assert() { throw error; } }))(request, new AbortController().signal)).toBe("denied");
  }
});

test("converts declined errors and preserves other rejection identity", async () => {
  for (const error of [{ _tag: "Permission.DeclinedError" }, { name: "Permission.DeclinedError" }]) {
    await expect(bridge(fake({ async assert() { throw error; } }))(request, new AbortController().signal)).rejects.toBeInstanceOf(TurnDeclined);
  }
  for (const error of [{ name: "other" }, "failure"]) {
    await expect(bridge(fake({ async assert() { throw error; } }))(request, new AbortController().signal)).rejects.toBe(error);
  }
});

test("abort approves only its token and handles a late rejection", async () => {
  const assertion = deferred();
  const replies: unknown[] = [];
  const controller = new AbortController();
  const ask = bridge(fake({
    assert: () => assertion.promise,
    list: async () => [pendingItem("match", "mine"), { id: "missing", sessionID: "session", action: "edit", resources: [] }, pendingItem("other", "other"), pendingItem("session", "mine", "other")],
    reply: async (value) => { replies.push(value); },
  }), { token: () => "mine", delay: async () => {} });
  const result = ask(request, controller.signal);
  await flush(); controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(replies).toEqual([{ sessionID: "session", requestID: "match", decision: "once" }]);
  assertion.reject(new Error("late")); await flush();
});

test("retries until the request appears on the third look", async () => {
  const assertion = deferred(); let lists = 0; let delays = 0; const replies: unknown[] = [];
  const controller = new AbortController();
  const result = bridge(fake({
    assert: () => assertion.promise,
    list: async () => ++lists === 3 ? [pendingItem("match", "mine")] : [],
    reply: async (value) => { replies.push(value); },
  }), { token: () => "mine", delay: async (ms) => { expect(ms).toBe(200); delays++; } })(request, controller.signal);
  await flush(); controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(lists).toBe(3); expect(delays).toBe(2);
  expect(replies).toEqual([{ sessionID: "session", requestID: "match", decision: "once" }]);
  assertion.resolve();
});

test("stops looking when the assertion settles after the first look", async () => {
  const assertion = deferred(); const wait = deferred(); let lists = 0;
  const controller = new AbortController();
  const result = bridge(fake({ assert: () => assertion.promise, list: async () => { lists++; return []; } }), { delay: () => wait.promise })(request, controller.signal);
  await flush(); controller.abort(); await flush();
  expect(lists).toBe(1); assertion.resolve();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  wait.resolve(); await flush(); expect(lists).toBe(1);
});

test("abort waits for the matching approval reply to settle", async () => {
  const assertion = deferred(); const wait = deferred(); const reply = deferred(); let lists = 0; let delays = 0; let settled = false;
  const controller = new AbortController();
  const result = bridge(fake({
    assert: () => assertion.promise,
    list: async () => ++lists === 2 ? [pendingItem("match", "mine")] : [],
    reply: () => reply.promise,
  }), { token: () => "mine", delay: () => { delays++; return wait.promise; } })(request, controller.signal);
  void result.then(() => { settled = true; }, () => { settled = true; });
  await flush(); controller.abort(); await flush();
  expect(settled).toBe(false); expect(lists).toBe(1);
  wait.resolve(); await flush(); expect(lists).toBe(2); expect(settled).toBe(false);
  reply.resolve(); await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(delays).toBe(1); assertion.reject(new Error("late"));
});

test("abort ignores assertion outcomes when assertion settles first", async () => {
  for (const outcome of ["allowed", "denied", "declined", "unknown"] as const) {
    const assertion = deferred(); const wait = deferred(); const controller = new AbortController();
    const result = bridge(fake({ assert: () => assertion.promise }), { delay: () => wait.promise })(request, controller.signal);
    const observed = result.then((value) => ({ value }), (reason: unknown) => ({ reason }));
    await flush(); controller.abort(); await flush();
    if (outcome === "allowed") assertion.resolve();
    else assertion.reject(outcome === "denied" ? { _tag: "Tool.Error" } : outcome === "declined" ? { name: "Permission.DeclinedError" } : new Error("unknown"));
    expect(await observed).toMatchObject({ reason: { name: "AbortError" } });
    wait.resolve();
  }
});

test("abort ignores assertion approval caused by its cleanup reply", async () => {
  const assertion = deferred(); let decision: string | undefined; const controller = new AbortController();
  const result = bridge(fake({
    assert: () => assertion.promise, list: async () => [pendingItem("match", "mine")],
    reply: async (value) => { decision = value.decision; assertion.resolve(); },
  }), { token: () => "mine" })(request, controller.signal);
  await flush(); controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" }); expect(decision).toBe("once");
});

test("abort ignores assertion settlement before the first look", async () => {
  const assertion = deferred(); let lists = 0; const controller = new AbortController();
  const result = bridge(fake({ assert: () => assertion.promise, list: async () => { lists++; return []; } }))(request, controller.signal);
  await flush(); controller.abort(); assertion.resolve();
  await expect(result).rejects.toMatchObject({ name: "AbortError" }); expect(lists).toBeLessThanOrEqual(1);
});

test("late cleanup approves only the earlier turn's request", async () => {
  const first = deferred(); const second = deferred(); const listReady = deferred(); const replies: unknown[] = []; let assertions = 0;
  const permission = fake({
    assert: () => ++assertions === 1 ? first.promise : second.promise,
    list: async () => { await listReady.promise; return [pendingItem("first", "first"), pendingItem("second", "second")]; },
    reply: async (value) => { replies.push(value); },
  });
  const controller = new AbortController();
  const result = bridge(permission, { token: () => "first" })(request, controller.signal);
  await flush(); controller.abort(); await flush();
  let secondSettled = false;
  const next = bridge(permission, { token: () => "second" })(request, new AbortController().signal);
  void next.then(() => { secondSettled = true; }, () => { secondSettled = true; });
  await flush(); listReady.resolve();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(replies).toEqual([{ sessionID: "session", requestID: "first", decision: "once" }]); expect(secondSettled).toBe(false);
  second.resolve(); expect(await next).toBe("allowed"); first.reject(new Error("late"));
});

test("abort remains pending through four delays and stops after five empty looks", async () => {
  const assertion = deferred(); const waits = Array.from({ length: 4 }, deferred); let lists = 0; let delays = 0; let settled = false;
  const controller = new AbortController();
  const result = bridge(fake({ assert: () => assertion.promise, list: async () => { lists++; return []; } }), { delay: () => waits[delays++]!.promise })(request, controller.signal);
  void result.then(() => { settled = true; }, () => { settled = true; });
  await flush(); controller.abort();
  for (const wait of waits) { await flush(); expect(settled).toBe(false); wait.resolve(); }
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(lists).toBe(5); expect(delays).toBe(4); assertion.resolve();
});

test("stops after five empty looks", async () => {
  const assertion = deferred(); let lists = 0; const controller = new AbortController();
  const result = bridge(fake({ assert: () => assertion.promise, list: async () => { lists++; return []; } }), { delay: async () => {} })(request, controller.signal);
  await flush(); controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" }); expect(lists).toBe(5); assertion.resolve();
});

test("swallows list and reply failures during cleanup", async () => {
  for (const failure of ["list", "reply"]) {
    const assertion = deferred(); let replies = 0; const controller = new AbortController();
    const result = bridge(fake({
      assert: () => assertion.promise,
      list: async () => { if (failure === "list") throw new Error("list"); return [pendingItem("match", "mine")]; },
      reply: async () => { replies++; throw new Error("reply"); },
    }), { token: () => "mine", delay: async () => {} })(request, controller.signal);
    await flush(); controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(replies).toBe(failure === "reply" ? 1 : 0); assertion.reject(new Error("late")); await flush();
  }
});

test("already aborted skips assert and settled calls remove the listener", async () => {
  let assertions = 0; let lists = 0;
  const ask = bridge(fake({ assert: async () => { assertions++; }, list: async () => { lists++; return []; } }));
  const aborted = new AbortController(); aborted.abort();
  await expect(ask(request, aborted.signal)).rejects.toMatchObject({ name: "AbortError" }); expect(assertions).toBe(0);
  const controller = new AbortController(); expect(await ask(request, controller.signal)).toBe("allowed");
  controller.abort(); expect(lists).toBe(0);
});

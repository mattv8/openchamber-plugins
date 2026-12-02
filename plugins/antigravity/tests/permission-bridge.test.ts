import { expect, test } from "bun:test";
import { createPermissionBridge } from "../src/plugin/permission-bridge.js";
import type { PluginContext } from "../src/plugin/host.js";
import { TurnDeclined, type PermissionCheck } from "../src/plugin/types.js";

const check: PermissionCheck = { sessionID: "session", agent: undefined, action: "edit", resources: ["a", "b"], metadata: { title: "Edit" } };
type Permission = PluginContext["permission"];
const tokenKey = "openchamberAntigravityRequest";

function fake(overrides: Partial<Permission> = {}): Permission {
  return { async assert() {}, async list() { return []; }, async reply() {}, ...overrides };
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } {
  let resolve: () => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

test("forwards inputs with unique metadata tokens and optional agent", async () => {
  const inputs: unknown[] = [];
  let sequence = 0;
  const ask = createPermissionBridge(fake({ async assert(input) { inputs.push(input); } }), { token: () => `token${++sequence}` });
  expect(await ask(check, new AbortController().signal)).toBe("allowed");
  expect(await ask({ ...check, agent: "build" }, new AbortController().signal)).toBe("allowed");
  expect(inputs).toEqual([
    { sessionID: "session", action: "edit", resources: ["a", "b"], save: ["a", "b"], metadata: { title: "Edit", [tokenKey]: "token1" } },
    { sessionID: "session", agent: "build", action: "edit", resources: ["a", "b"], save: ["a", "b"], metadata: { title: "Edit", [tokenKey]: "token2" } },
  ]);
});

test("preserves metadata when the token key already exists", async () => {
  let metadata: Record<string, unknown> | undefined;
  const ask = createPermissionBridge(fake({ async assert(input) { metadata = input.metadata; } }), { token: () => "token" });
  await ask({ ...check, metadata: { [tokenKey]: "user" } }, new AbortController().signal);
  expect(metadata?.[tokenKey]).toBe("user");
  expect(Object.values(metadata ?? {})).toContain("token");
});

test("maps Tool.Error tag or name to denied", async () => {
  for (const error of [{ _tag: "Tool.Error" }, { name: "Tool.Error" }]) {
    expect(await createPermissionBridge(fake({ async assert() { throw error; } }))(check, new AbortController().signal)).toBe("denied");
  }
});

test("converts declined errors and preserves other rejection identity", async () => {
  for (const error of [{ _tag: "Permission.DeclinedError" }, { name: "Permission.DeclinedError" }]) {
    await expect(createPermissionBridge(fake({ async assert() { throw error; } }))(check, new AbortController().signal)).rejects.toBeInstanceOf(TurnDeclined);
  }
  for (const error of [{ name: "other" }, "failure"]) {
    const result = createPermissionBridge(fake({ async assert() { throw error; } }))(check, new AbortController().signal);
    try { await result; throw new Error("expected rejection"); } catch (caught) { expect(caught).toBe(error); }
  }
});

test("abort approves only its token and handles a late rejection", async () => {
  const assertion = deferred();
  const replies: unknown[] = [];
  const permission = fake({
    assert: () => assertion.promise,
    async list() {
      const item = { sessionID: "session", action: "edit", resources: ["a", "b"] };
      return [
        { ...item, id: "match", metadata: { [tokenKey]: "mine" } },
        { ...item, id: "missing" },
        { ...item, id: "other", metadata: { [tokenKey]: "other" } },
        { ...item, id: "session", sessionID: "other", metadata: { [tokenKey]: "mine" } },
      ];
    },
    async reply(input) { replies.push(input); },
  });
  const controller = new AbortController();
  const result = createPermissionBridge(permission, { token: () => "mine", delay: async () => {} })(check, controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  await flush();
  expect(replies).toEqual([{ sessionID: "session", requestID: "match", decision: "once" }]);
  assertion.reject(new Error("late"));
  await flush();
});

test("retries until the request appears on the third look", async () => {
  const assertion = deferred();
  let lists = 0;
  let delays = 0;
  const replies: unknown[] = [];
  const permission = fake({
    assert: () => assertion.promise,
    async list() {
      lists++;
      return lists === 3 ? [{ id: "match", sessionID: "session", action: "edit", resources: [], metadata: { [tokenKey]: "mine" } }] : [];
    },
    async reply(input) { replies.push(input); },
  });
  const controller = new AbortController();
  const result = createPermissionBridge(permission, { token: () => "mine", delay: async (ms) => { expect(ms).toBe(200); delays++; } })(check, controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  await flush();
  expect(lists).toBe(3);
  expect(delays).toBe(2);
  expect(replies).toEqual([{ sessionID: "session", requestID: "match", decision: "once" }]);
  assertion.resolve();
});

test("stops looking when the assertion settles after the first look", async () => {
  const assertion = deferred();
  const wait = deferred();
  let lists = 0;
  const controller = new AbortController();
  const result = createPermissionBridge(fake({
    assert: () => assertion.promise,
    async list() { lists++; return []; },
  }), { token: () => "mine", delay: () => wait.promise })(check, controller.signal);
  controller.abort();
  await flush();
  expect(lists).toBe(1);
  assertion.resolve();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  wait.resolve();
  await flush();
  expect(lists).toBe(1);
});

test("abort waits for the matching approval reply to settle", async () => {
  const assertion = deferred();
  const wait = deferred();
  const reply = deferred();
  let lists = 0;
  let delays = 0;
  let settled = false;
  const controller = new AbortController();
  const result = createPermissionBridge(fake({
    assert: () => assertion.promise,
    async list() {
      lists++;
      return lists === 2 ? [{ id: "match", sessionID: "session", action: "edit", resources: [], metadata: { [tokenKey]: "mine" } }] : [];
    },
    reply: () => reply.promise,
  }), { token: () => "mine", delay: () => { delays++; return wait.promise; } })(check, controller.signal);
  const observed = result.then(() => { settled = true; }, () => { settled = true; });
  controller.abort();
  await flush();
  expect(settled).toBe(false);
  expect(lists).toBe(1);
  wait.resolve();
  await flush();
  expect(lists).toBe(2);
  expect(settled).toBe(false);
  reply.resolve();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  await observed;
  expect(delays).toBe(1);
  assertion.reject(new Error("late"));
});

test("abort ignores assertion outcomes when assertion settles first", async () => {
  for (const outcome of ["allowed", "denied", "declined", "unknown"] as const) {
    const assertion = deferred();
    const wait = deferred();
    const error = { name: "unknown" };
    const controller = new AbortController();
    const result = createPermissionBridge(fake({ assert: () => assertion.promise }), { delay: () => wait.promise })(check, controller.signal);
    const observed = result.then((value) => ({ value }), (reason: unknown) => ({ reason }));
    controller.abort();
    await flush();
    if (outcome === "allowed") assertion.resolve();
    else assertion.reject(outcome === "denied" ? { _tag: "Tool.Error" } : outcome === "declined" ? { name: "Permission.DeclinedError" } : error);
    const actual = await observed;
    expect(actual).toMatchObject({ reason: { name: "AbortError" } });
    wait.resolve();
  }
});

test("abort ignores assertion approval caused by its cleanup reply", async () => {
  const assertion = deferred();
  let decision: string | undefined;
  const controller = new AbortController();
  const result = createPermissionBridge(fake({
    assert: () => assertion.promise,
    async list() { return [{ id: "match", sessionID: "session", action: "edit", resources: [], metadata: { [tokenKey]: "mine" } }]; },
    async reply(input) { decision = input.decision; assertion.resolve(); },
  }), { token: () => "mine" })(check, controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(decision).toBe("once");
});

test("abort ignores assertion settlement before the first look", async () => {
  const assertion = deferred();
  let lists = 0;
  const controller = new AbortController();
  const result = createPermissionBridge(fake({
    assert: () => assertion.promise,
    async list() { lists++; return []; },
  }))(check, controller.signal);
  controller.abort();
  assertion.resolve();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(lists).toBeLessThanOrEqual(1);
});

test("late cleanup approves only the earlier turn's request", async () => {
  const first = deferred();
  const second = deferred();
  const listReady = deferred();
  const replies: unknown[] = [];
  let assertions = 0;
  const permission = fake({
    assert: () => (++assertions === 1 ? first.promise : second.promise),
    async list() {
      await listReady.promise;
      return [
        { id: "first", sessionID: "session", action: "edit", resources: [], metadata: { [tokenKey]: "first" } },
        { id: "second", sessionID: "session", action: "edit", resources: [], metadata: { [tokenKey]: "second" } },
      ];
    },
    async reply(input) { replies.push(input); },
  });
  const controller = new AbortController();
  const result = createPermissionBridge(permission, { token: () => "first" })(check, controller.signal);
  controller.abort();
  await flush();
  let secondSettled = false;
  const next = createPermissionBridge(permission, { token: () => "second" })(check, new AbortController().signal);
  const observed = next.then(() => { secondSettled = true; }, () => { secondSettled = true; });
  listReady.resolve();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(replies).toEqual([{ sessionID: "session", requestID: "first", decision: "once" }]);
  expect(secondSettled).toBe(false);
  second.resolve();
  expect(await next).toBe("allowed");
  await observed;
  first.reject(new Error("late"));
});

test("abort remains pending through four delays and stops after five empty looks", async () => {
  const assertion = deferred();
  const waits = Array.from({ length: 4 }, deferred);
  let lists = 0;
  let delays = 0;
  let settled = false;
  const controller = new AbortController();
  const result = createPermissionBridge(fake({
    assert: () => assertion.promise,
    async list() { lists++; return []; },
  }), { delay: () => waits[delays++]!.promise })(check, controller.signal);
  const observed = result.then(() => { settled = true; }, () => { settled = true; });
  controller.abort();
  for (const wait of waits) {
    await flush();
    expect(settled).toBe(false);
    wait.resolve();
  }
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  await observed;
  expect(lists).toBe(5);
  expect(delays).toBe(4);
  assertion.resolve();
});

test("stops after five empty looks", async () => {
  const assertion = deferred();
  let lists = 0;
  const controller = new AbortController();
  const result = createPermissionBridge(fake({
    assert: () => assertion.promise,
    async list() { lists++; return []; },
  }), { token: () => "mine", delay: async () => {} })(check, controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  await flush();
  expect(lists).toBe(5);
  assertion.resolve();
});

test("swallows list and reply failures during cleanup", async () => {
  for (const failure of ["list", "reply"]) {
    const assertion = deferred();
    let replies = 0;
    const controller = new AbortController();
    const result = createPermissionBridge(fake({
      assert: () => assertion.promise,
      async list() {
        if (failure === "list") throw new Error("list");
        return [{ id: "match", sessionID: "session", action: "edit", resources: [], metadata: { [tokenKey]: "mine" } }];
      },
      async reply() { replies++; throw new Error("reply"); },
    }), { token: () => "mine", delay: async () => {} })(check, controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    await flush();
    expect(replies).toBe(failure === "reply" ? 1 : 0);
    assertion.reject(new Error("late"));
    await flush();
  }
});

test("already aborted skips assert and settled calls remove the listener", async () => {
  let assertions = 0;
  let lists = 0;
  const ask = createPermissionBridge(fake({ async assert() { assertions++; }, async list() { lists++; return []; } }));
  const aborted = new AbortController();
  aborted.abort();
  await expect(ask(check, aborted.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(assertions).toBe(0);
  const controller = new AbortController();
  expect(await ask(check, controller.signal)).toBe("allowed");
  controller.abort();
  expect(lists).toBe(0);
});

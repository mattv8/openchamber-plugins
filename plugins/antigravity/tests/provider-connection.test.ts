import { beforeEach, expect, test } from "bun:test";
import { createProviderConnection } from "../src/plugin/provider-connection.js";
import { createFakeContext } from "./support/fake-context.js";
import type { ConnectionInfo, PluginContext } from "../src/plugin/host.js";

beforeEach(() => { Reflect.deleteProperty(globalThis, Symbol.for("openchamber.antigravity.provider-connection")); });

function setup(seed?: Readonly<Record<string, boolean>>) {
  const fake = createFakeContext({ directory: "/project", ...(seed === undefined ? {} : { seed }) });
  const warnings: string[] = [];
  const make = () => createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: (message) => { warnings.push(message); }, isOwned: () => true });
  return { fake, warnings, make };
}

function barrier() {
  let release = (): void => {};
  let enter = (): void => {};
  const until = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  return { until, entered, release, enter };
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const until = Date.now() + 1000;
  while (!condition()) {
    if (Date.now() > until) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => { setTimeout(resolve, 1); });
  }
}

function locations() {
  const sharedConnections: ConnectionInfo[] = [];
  const sharedStorage = new Map<string, Parameters<PluginContext["storage"]["set"]>[1]>();
  const first = createFakeContext({ directory: "/first", sharedConnections, sharedStorage });
  const second = createFakeContext({ directory: "/second", sharedConnections, sharedStorage });
  const make = (fake: typeof first) => createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true, connectDeadlineMs: 20 });
  return { first, second, make };
}

test("registers the external method when ownership is gained", async () => {
  const fake = createFakeContext({ directory: "/project" });
  let owned = false;
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => owned });
  await connection.register();
  expect(fake.integration.methods).toEqual([]);
  owned = true;
  await connection.ownershipChanged();
  expect(fake.integration.name).toBe("Google Antigravity");
  expect(fake.integration.methods).toEqual([{ id: "cli", type: "external", label: "Antigravity CLI sign-in" }]);
});

test("connects once, records existing connections and respects a removed account", async () => {
  const first = setup();
  const connection = first.make();
  await connection.register();
  await connection.signedIn();
  await connection.signedIn();
  expect(first.fake.integration.connections).toHaveLength(1);
  expect(first.fake.storage.get("providerConnected")).toBe(true);

  const existing = setup();
  existing.fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  const second = existing.make();
  await second.register();
  await second.signedIn();
  expect(existing.fake.integration.connections).toHaveLength(1);
  expect(existing.fake.storage.get("providerConnected")).toBe(true);

  Reflect.deleteProperty(globalThis, Symbol.for("openchamber.antigravity.provider-connection"));
  const removed = setup({ providerConnected: true });
  const third = removed.make();
  await third.register();
  await third.signedIn();
  expect(removed.fake.integration.connections).toHaveLength(0);
});

test("serializes simultaneous sign-in across plugin instances", async () => {
  const { first: firstHost, second: secondHost, make } = locations();
  const first = make(firstHost);
  const second = make(secondHost);
  await first.register();
  await second.register();
  const gate = barrier();
  firstHost.integration.holdActive(gate.until, gate.enter);
  const a = first.signedIn();
  await gate.entered;
  const b = second.signedIn();
  gate.release();
  await Promise.all([a, b]);
  expect(firstHost.integration.connections).toHaveLength(1);
});

test("waits for ownership reload before connecting a model list", async () => {
  const fake = createFakeContext({ directory: "/project" });
  let owned = false;
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => owned });
  await connection.register();
  const gate = barrier();
  fake.integration.holdIntegrationReload(gate.until, gate.enter);
  owned = true;
  const reload = connection.ownershipChanged();
  await gate.entered;
  const signingIn = connection.signedIn();
  gate.release();
  await Promise.all([reload, signingIn]);
  expect(fake.integration.connections).toHaveLength(1);
});

test("does not connect if ownership is lost while the active connection is read", async () => {
  const fake = createFakeContext({ directory: "/project" });
  let owned = true;
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => owned });
  await connection.register();
  const gate = barrier();
  fake.integration.holdActive(gate.until, gate.enter);
  const pending = connection.signedIn();
  await gate.entered;
  owned = false;
  gate.release();
  await pending;
  expect(fake.integration.connections).toEqual([]);
});

test("reports and clears sign-in status without creating another connection", async () => {
  const { fake, make } = setup();
  const connection = make();
  await connection.register();
  await connection.signInNeeded("Sign in");
  expect(fake.integration.statusCalls).toHaveLength(0);
  await connection.signedIn();
  await connection.signInNeeded("Sign in");
  expect(fake.integration.connections[0]?.status).toEqual({ status: "needs_auth", message: "Sign in" });
  fake.integration.hideActiveStatus(true);
  await connection.signedIn();
  expect(fake.integration.connections[0]?.status).toBeUndefined();
  expect(fake.integration.connections).toHaveLength(1);
});

test("clears a status already on an active connection", async () => {
  const { fake, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external", status: { status: "needs_auth", message: "old" } });
  const connection = make();
  await connection.register();
  await connection.signedIn();
  expect(fake.integration.connections[0]?.status).toBeUndefined();
});

test("another instance clears the status reported before models arrive", async () => {
  const { first: firstHost, second: secondHost, make } = locations();
  firstHost.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  firstHost.integration.hideActiveStatus(true);
  secondHost.integration.hideActiveStatus(true);
  const first = make(firstHost);
  const second = make(secondHost);
  await first.register();
  await second.register();
  await first.signInNeeded("Sign in");
  await second.signedIn();
  await waitUntil(() => firstHost.integration.statusCalls.length === 2);
  expect(firstHost.integration.connections[0]?.status).toBeUndefined();
});

test("withdraws the integration after connection failure", async () => {
  const { fake, warnings, make } = setup();
  fake.integration.failConnect(true);
  const connection = make();
  await connection.register();
  await connection.signedIn();
  await connection.signedIn();
  expect(warnings).toEqual(["[openchamber-antigravity] Could not connect the Antigravity provider in OpenCode."]);
  expect(fake.integration.methods).toEqual([]);
  expect(fake.integration.gated()).toBe(false);
});

test("does nothing on an older host without integration", async () => {
  const fake = createFakeContext({ directory: "/project", withoutIntegration: true });
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true });
  expect(await connection.register()).toBeUndefined();
  await connection.ownershipChanged();
  await connection.signedIn();
  await connection.signInNeeded("Sign in");
  expect(fake.integration.connections).toEqual([]);
  expect(fake.integration.gated()).toBe(false);
});

test("does nothing when an older host lacks an integration function", async () => {
  const fake = createFakeContext({ directory: "/project" });
  if (!fake.context.integration) throw new Error("expected integration");
  Reflect.deleteProperty(fake.context.integration.connection, "status");
  const warnings: string[] = [];
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: (message) => { warnings.push(message); }, isOwned: () => true });
  expect(await connection.register()).toBeUndefined();
  await connection.signedIn();
  await connection.signInNeeded("Sign in");
  expect(fake.integration.connections).toEqual([]);
  expect(fake.integration.methods).toEqual([]);
  expect(warnings).toEqual([]);
  expect(fake.integration.gated()).toBe(false);
});

test("a rejected registration fails open without rejecting setup", async () => {
  const fake = createFakeContext({ directory: "/project", rejectRegistration: "integration" });
  const warnings: string[] = [];
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: (message) => { warnings.push(message); }, isOwned: () => true });
  expect(await connection.register()).toBeUndefined();
  await connection.signedIn();
  expect(fake.integration.methods).toEqual([]);
  expect(fake.integration.connections).toEqual([]);
  expect(warnings).toHaveLength(1);
  expect(fake.integration.gated()).toBe(false);
});

test("failed storage and active reads withdraw their integration", async () => {
  const storageFailure = setup();
  storageFailure.fake.failReads("providerConnected");
  const first = storageFailure.make();
  await first.register();
  await first.signedIn();
  expect(storageFailure.fake.integration.gated()).toBe(false);
  expect(storageFailure.warnings).toHaveLength(1);

  const activeFailure = setup();
  activeFailure.fake.integration.failActive(true);
  const second = activeFailure.make();
  await second.register();
  await second.signedIn();
  expect(activeFailure.fake.integration.gated()).toBe(false);
  expect(activeFailure.warnings).toHaveLength(1);
});

test("failed flag writes warn once and do not create another account", async () => {
  const { fake, warnings, make } = setup();
  fake.failWrites("providerConnected");
  const connection = make();
  await connection.register();
  await connection.signedIn();
  fake.integration.removeConnections();
  await connection.signedIn();
  expect(fake.integration.connections).toHaveLength(0);
  expect(fake.integration.connectCalls).toHaveLength(1);
  expect(warnings).toHaveLength(1);
});

test("a rejected status is logged once and leaves the connection available", async () => {
  const { fake, warnings, make } = setup();
  const connection = make();
  await connection.register();
  await connection.signedIn();
  fake.integration.failStatus(true);
  await connection.signInNeeded("Sign in");
  await connection.signInNeeded("Sign in");
  expect(warnings).toHaveLength(1);
  expect(fake.integration.connections).toHaveLength(1);
  expect(fake.integration.methods).toHaveLength(1);
  expect(fake.integration.gated()).toBe(false);
});

test("a throwing warning does not reject a failure or prevent later calls", async () => {
  const fake = createFakeContext({ directory: "/project" });
  fake.integration.failConnect(true);
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => { throw new Error("warning failed"); }, isOwned: () => true });
  await connection.register();
  await expect(connection.signedIn()).resolves.toBeUndefined();
  await expect(connection.signedIn()).resolves.toBeUndefined();
  expect(fake.integration.gated()).toBe(false);
});

test("a rejected integration reload disables later connection attempts", async () => {
  const { fake, warnings, make } = setup();
  const connection = make();
  await connection.register();
  fake.integration.failIntegrationReload(true);
  await connection.ownershipChanged();
  await connection.signedIn();
  expect(warnings).toHaveLength(1);
  expect(fake.integration.connections).toHaveLength(0);
  expect(fake.integration.methods).toEqual([]);
  expect(fake.disposed).toContain("integration");
  expect(fake.integration.gated()).toBe(false);
});

test("a method registration error withdraws after the callback returns", async () => {
  const { fake, make } = setup();
  const gate = barrier();
  fake.integration.failMethod(true);
  fake.integration.holdIntegrationReload(gate.until, gate.enter);
  const connection = make();
  await connection.register();
  await gate.entered;
  expect(fake.integration.reloadsDuringTransform).toBe(0);
  expect(fake.integration.gated()).toBe(false);
  gate.release();
});

test("a sign-in failure observes a connection even if it is later removed", async () => {
  const { fake, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  const connection = make();
  await connection.register();
  await connection.signInNeeded("Sign in");
  fake.integration.removeConnections();
  await connection.signedIn();
  expect(fake.integration.connectCalls).toHaveLength(0);
});

test("close while active lookup is held starts no connection", async () => {
  const { fake, make } = setup();
  const gate = barrier();
  fake.integration.holdActive(gate.until, gate.enter);
  const connection = make();
  await connection.register();
  const pending = connection.signedIn();
  await gate.entered;
  connection.close();
  gate.release();
  await pending;
  expect(fake.integration.connectCalls).toHaveLength(0);
});

test("a held authentication report is cleared after recovery", async () => {
  const { fake, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  fake.integration.hideActiveStatus(true);
  const gate = barrier();
  fake.integration.holdStatus(gate.until, gate.enter);
  const connection = make();
  await connection.register();
  const report = connection.signInNeeded("Sign in");
  await gate.entered;
  const recovery = connection.signedIn();
  gate.release();
  await Promise.all([report, recovery]);
  expect(fake.integration.connections[0]?.status).toBeUndefined();
});

test("recovery clears an authentication report whose active lookup was delayed", async () => {
  const { fake, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  fake.integration.hideActiveStatus(true);
  const gate = barrier();
  fake.integration.holdActive(gate.until, gate.enter);
  const connection = make();
  await connection.register();
  const report = connection.signInNeeded("Sign in");
  await gate.entered;
  fake.integration.holdActive(Promise.resolve());
  const recovery = connection.signedIn();
  await Promise.race([recovery, new Promise<void>((resolve) => { setTimeout(resolve, 30); })]);
  gate.release();
  await Promise.all([report, recovery]);
  expect(fake.integration.connections[0]?.status).toBeUndefined();
});

test("a rejected status clear is retried on the next model list", async () => {
  const { fake, warnings, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  fake.integration.hideActiveStatus(true);
  const connection = make();
  await connection.register();
  await connection.signInNeeded("Sign in");
  fake.integration.failStatus(true);
  await connection.signedIn();
  expect(fake.integration.connections[0]?.status?.status).toBe("needs_auth");
  expect(warnings).toHaveLength(1);
  fake.integration.failStatus(false);
  await connection.signedIn();
  expect(fake.integration.connections[0]?.status).toBeUndefined();
  expect(warnings).toHaveLength(1);
});

test("a failed connection flag write is retried while the connection exists", async () => {
  const { fake, make } = setup();
  fake.failWrites("providerConnected");
  const connection = make();
  await connection.register();
  await connection.signedIn();
  expect(fake.integration.connections).toHaveLength(1);
  expect(fake.storage.has("providerConnected")).toBe(false);
  fake.failWrites(undefined);
  await connection.signedIn();
  await waitUntil(() => fake.storage.get("providerConnected") === true);
  expect(fake.integration.connectCalls).toHaveLength(1);
});

test("repeating an authentication message does not report it twice", async () => {
  const { fake, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  const connection = make();
  await connection.register();
  await connection.signInNeeded("Sign in");
  await connection.signInNeeded("Sign in");
  expect(fake.integration.statusCalls).toHaveLength(1);
});

test("a stalled connect expires and releases a waiting instance", async () => {
  const { first: fake, second: other } = locations();
  const gate = barrier();
  let finished = (): void => {};
  const lateFinished = new Promise<void>((resolve) => { finished = resolve; });
  fake.integration.holdConnect(gate.until, gate.enter, finished);
  const make = (host: typeof fake) => createProviderConnection({ integration: host.context.integration, storage: host.context.storage, warn: () => {}, isOwned: () => true, connectDeadlineMs: 20 });
  const first = make(fake);
  const second = make(other);
  await first.register();
  await second.register();
  const a = first.signedIn();
  await gate.entered;
  const b = second.signedIn();
  await Promise.all([a, b]);
  expect(fake.integration.connectCalls).toHaveLength(1);
  expect(fake.integration.gated()).toBe(false);
  expect(other.integration.gated()).toBe(false);
  gate.release();
  await lateFinished;
  await waitUntil(() => fake.storage.has("providerConnected"));
  expect(fake.integration.connectCalls).toHaveLength(1);
  expect(fake.storage.has("providerConnected")).toBe(true);
  expect(fake.integration.statusCalls).toHaveLength(0);
});

test("a waiter connects after the previous connection attempt rejects", async () => {
  const { first: fake, second: other, make } = locations();
  const gate = barrier();
  fake.integration.holdConnect(gate.until, gate.enter);
  fake.integration.failNextConnect();
  const first = make(fake);
  const second = make(other);
  await first.register();
  await second.register();
  const a = first.signedIn();
  await gate.entered;
  const b = second.signedIn();
  gate.release();
  await Promise.all([a, b]);
  expect(fake.integration.connections).toHaveLength(1);
  expect(fake.integration.gated()).toBe(false);
});

test("a timed-out read withdraws only its location and another location connects", async () => {
  const { first, second, make } = locations();
  const gate = barrier();
  first.integration.holdActive(gate.until, gate.enter);
  const a = createProviderConnection({ integration: first.context.integration, storage: first.context.storage, warn: () => {}, isOwned: () => true, readDeadlineMs: 20 });
  const b = make(second);
  await a.register();
  await b.register();
  const pending = a.signedIn();
  await gate.entered;
  await pending;
  expect(first.integration.gated()).toBe(false);
  await b.signedIn();
  expect(second.integration.connections).toHaveLength(1);
  expect(second.integration.gated()).toBe(false);
  gate.release();
});

test("recovery in another location clears an in-flight report", async () => {
  const { first, second, make } = locations();
  first.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  first.integration.hideActiveStatus(true);
  second.integration.hideActiveStatus(true);
  const gate = barrier();
  first.integration.holdStatus(gate.until, gate.enter);
  const a = make(first);
  const b = make(second);
  await a.register();
  await b.register();
  const reporting = a.signInNeeded("Sign in");
  await gate.entered;
  await b.signedIn();
  gate.release();
  await reporting;
  await waitUntil(() => first.integration.statusCalls.length === 2);
  expect(first.integration.connections[0]?.status).toBeUndefined();
});

test("a slow withdrawal after a rejected connect does not abandon other locations", async () => {
  const { first, second, make } = locations();
  const gate = barrier();
  first.integration.failNextConnect();
  first.integration.holdIntegrationReload(gate.until, gate.enter);
  const a = make(first);
  const b = make(second);
  await a.register();
  await b.register();
  const failing = a.signedIn();
  await gate.entered;
  await new Promise((resolve) => { setTimeout(resolve, 35); });
  await b.signedIn();
  expect(second.integration.connections).toHaveLength(1);
  expect(second.integration.connectCalls).toHaveLength(1);
  gate.release();
  await failing;
  expect(first.integration.gated()).toBe(false);
  expect(second.integration.gated()).toBe(false);
});

test("a timed-out write withdraws an idle location as well", async () => {
  const { first, second, make } = locations();
  const gate = barrier();
  first.integration.holdConnect(gate.until, gate.enter);
  const a = make(first);
  const b = make(second);
  await a.register();
  await b.register();
  const pending = a.signedIn();
  await gate.entered;
  await pending;
  await waitUntil(() => !second.integration.gated());
  expect(first.integration.gated()).toBe(false);
  expect(first.integration.connectCalls).toHaveLength(1);
  expect(second.integration.connectCalls).toHaveLength(0);
  gate.release();
});

test("a late connection after losing ownership still prevents reconnection", async () => {
  const fake = createFakeContext({ directory: "/project" });
  const gate = barrier();
  fake.integration.holdConnect(gate.until, gate.enter);
  let owned = true;
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => owned });
  await connection.register();
  const pending = connection.signedIn();
  await gate.entered;
  owned = false;
  gate.release();
  await pending;
  expect(fake.storage.get("providerConnected")).toBe(true);
  fake.integration.removeConnections();
  owned = true;
  await connection.signedIn();
  expect(fake.integration.connectCalls).toHaveLength(1);
});

test("the same message is reported again for a different active connection", async () => {
  const { fake, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "one", label: "One", method: "external" });
  const connection = make();
  await connection.register();
  await connection.signInNeeded("Sign in");
  fake.integration.seedConnection({ type: "credential", id: "two", label: "Two", method: "external" });
  await connection.signInNeeded("Sign in");
  expect(fake.integration.statusCalls).toHaveLength(2);
});

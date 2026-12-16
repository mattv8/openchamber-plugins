import { beforeEach, expect, test } from "bun:test";
import { createProviderConnection } from "../src/plugin/provider-connection.js";
import { createConversationStore } from "../src/plugin/conversation-store.js";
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
  const restart = () => {
    Reflect.deleteProperty(globalThis, Symbol.for("openchamber.antigravity.provider-connection"));
    return createFakeContext({ directory: "/restart", sharedConnections, sharedStorage });
  };
  return { first, second, make, restart };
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

test("detecting a removed connection invalidates earlier conversations once, including legacy IDs", async () => {
  const { fake, make } = setup({ providerConnected: true });
  const store = createConversationStore(fake.context.storage, "/project");
  await store.set("session", "old");
  await fake.context.storage.set("conversation:legacy", "unbound");
  const connection = make();
  await connection.register();
  await connection.signedIn();
  expect(await store.get("session")).toBeUndefined();
  expect(await store.get("legacy")).toBeUndefined();
  await store.set("session", "new");
  await connection.signedIn();
  expect(await store.get("session")).toBe("new");
  await connection.signInNeeded("Sign in again");
  expect(await store.get("session")).toBeUndefined();
});

test("a stalled invalidation blocks reuse but not provider status or another project's sign-in", async () => {
  const { fake, make } = setup({ providerConnected: true });
  const store = createConversationStore(fake.context.storage, "/project");
  await store.set("session", "old");
  const gate = barrier();
  fake.holdWrites("conversationGeneration", gate.until, gate.enter);
  const connection = make();
  await connection.register();
  const pending = connection.signedIn();
  await gate.entered;
  try {
    const other = setup();
    const peer = other.make();
    await peer.register();
    const ready = Promise.all([peer.signedIn(), connection.signInNeeded("Sign in")]);
    expect(await Promise.race([ready.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 150))])).toBe(true);
    await expect(store.get("session")).rejects.toThrow("connection");
  } finally {
    gate.release();
    await pending;
  }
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
  await connection.signedIn();
  expect(fake.integration.connections[0]?.status).toBeUndefined();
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

test("keeps the integration after connection failure", async () => {
  const { fake, warnings, make } = setup();
  fake.integration.failConnect(true);
  const connection = make();
  await connection.register();
  await connection.signedIn();
  await connection.signedIn();
  expect(warnings).toEqual(["[openchamber-antigravity] Could not connect the Antigravity provider in OpenCode."]);
  expect(fake.integration.methods).toHaveLength(1);
  expect(fake.integration.connectCalls).toHaveLength(1);
  await connection.ownershipChanged();
  expect(fake.integration.registered()).toBe(true);
  fake.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  await connection.signedIn();
  await waitUntil(() => fake.storage.get("providerConnected") === true);
  await connection.signInNeeded("Sign in");
  expect(fake.integration.connections[0]?.status).toEqual({ status: "needs_auth", message: "Sign in" });
  await connection.signedIn();
  expect(fake.integration.connections[0]?.status).toBeUndefined();
  expect(fake.integration.connectCalls).toHaveLength(1);
});

test("a failed read can retry on the next model list", async () => {
  const { fake, make } = setup();
  fake.failReads("providerConnected");
  const connection = make();
  await connection.register();
  await connection.signedIn();
  fake.failReads(undefined);
  await connection.signedIn();
  expect(fake.integration.connections).toHaveLength(1);
});

test("ownership replay is retried after the host recovers", async () => {
  const fake = createFakeContext({ directory: "/project" });
  let owned = false;
  const warnings: string[] = [];
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: (message) => { warnings.push(message); }, isOwned: () => owned });
  await connection.register();
  owned = true;
  fake.integration.failIntegrationReload(true);
  await connection.ownershipChanged();
  fake.integration.failIntegrationReload(false);
  await connection.signedIn();
  await connection.signedIn();
  expect(fake.integration.registered()).toBe(true);
  expect(warnings).toHaveLength(1);
});

test("a method update failure is replayed on the next model list", async () => {
  const { fake, make } = setup();
  fake.integration.failMethod(true);
  const connection = make();
  await connection.register();
  fake.integration.failMethod(false);
  await connection.signedIn();
  expect(fake.integration.registered()).toBe(true);
});

test("a storage read failure does not prevent status recovery", async () => {
  const { fake, make } = setup();
  fake.integration.failConnect(true);
  const connection = make();
  await connection.register();
  await connection.signedIn();
  fake.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  await connection.signInNeeded("Sign in");
  fake.failReads("providerConnected");
  await connection.signedIn();
  expect(fake.integration.connections[0]?.status).toBeUndefined();
});

test("an older model list cannot clear a newer authentication failure", async () => {
  const { fake, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  const connection = make();
  await connection.register();
  const gate = barrier();
  fake.holdReads("providerConnected", gate.until, gate.enter);
  const recovery = connection.signedIn();
  await gate.entered;
  await connection.signInNeeded("Sign in");
  gate.release();
  await recovery;
  expect(fake.integration.connections[0]?.status).toEqual({ status: "needs_auth", message: "Sign in" });
});

test("concurrent model lists coalesce a failed owed replay", async () => {
  const fake = createFakeContext({ directory: "/project", seed: { providerConnected: true } });
  let owned = false;
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => owned });
  await connection.register();
  owned = true;
  fake.integration.failIntegrationReload(true);
  await connection.ownershipChanged();
  await Promise.all(Array.from({ length: 8 }, () => connection.signedIn()));
  expect(fake.integration.reloadCalls).toBeLessThanOrEqual(2);
  fake.integration.failIntegrationReload(false);
  await Promise.all(Array.from({ length: 8 }, () => connection.signedIn()));
  expect(fake.integration.reloadCalls).toBe(3);
  expect(fake.integration.registered()).toBe(true);
});

test("does nothing on an older host without integration", async () => {
  const fake = createFakeContext({ directory: "/project", withoutIntegration: true });
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true });
  expect(await connection.register()).toBeUndefined();
  await connection.ownershipChanged();
  await connection.signedIn();
  await connection.signInNeeded("Sign in");
  expect(fake.integration.connections).toEqual([]);
  expect(fake.integration.listed()).toBe(false);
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
  expect(fake.integration.listed()).toBe(false);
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
  expect(fake.integration.listed()).toBe(false);
});

test("failed storage and active reads keep their integration", async () => {
  const storageFailure = setup();
  storageFailure.fake.failReads("providerConnected");
  const first = storageFailure.make();
  await first.register();
  await first.signedIn();
  expect(storageFailure.fake.integration.registered()).toBe(true);
  expect(storageFailure.warnings).toHaveLength(1);

  const activeFailure = setup();
  activeFailure.fake.integration.failActive(true);
  const second = activeFailure.make();
  await second.register();
  await second.signedIn();
  expect(activeFailure.fake.integration.registered()).toBe(true);
  expect(activeFailure.warnings).toHaveLength(2);
});

test("failed flag writes prevent auto-connection and retain the integration", async () => {
  const { fake, warnings, make } = setup();
  fake.failWrites("providerConnected");
  const connection = make();
  await connection.register();
  await connection.signedIn();
  await connection.signedIn();
  expect(fake.integration.connections).toHaveLength(0);
  expect(fake.integration.connectCalls).toHaveLength(0);
  expect(warnings.filter((message) => message.includes("save the Antigravity provider connection"))).toHaveLength(1);
  expect(fake.integration.registered()).toBe(true);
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
  expect(fake.integration.registered()).toBe(true);
});

test("a throwing warning does not reject a failure or prevent later calls", async () => {
  const fake = createFakeContext({ directory: "/project" });
  fake.integration.failConnect(true);
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => { throw new Error("warning failed"); }, isOwned: () => true });
  await connection.register();
  await expect(connection.signedIn()).resolves.toBeUndefined();
  await expect(connection.signedIn()).resolves.toBeUndefined();
  expect(fake.integration.registered()).toBe(true);
});

test("a rejected integration reload leaves registration and connecting available", async () => {
  const { fake, warnings, make } = setup();
  const connection = make();
  await connection.register();
  fake.integration.failIntegrationReload(true);
  await connection.ownershipChanged();
  await connection.signedIn();
  expect(warnings).toHaveLength(1);
  expect(fake.integration.connections).toHaveLength(1);
  expect(fake.integration.registered()).toBe(true);
  expect(fake.disposed).not.toContain("integration");
});

test("a method registration error stops connecting without reloading", async () => {
  const { fake, make, warnings } = setup();
  fake.integration.failMethod(true);
  const connection = make();
  await connection.register();
  expect(fake.integration.reloadsDuringTransform).toBe(0);
  expect(fake.integration.reloadCalls).toBe(0);
  await connection.signedIn();
  expect(fake.integration.connectCalls).toHaveLength(0);
  expect(warnings).toHaveLength(1);
  fake.integration.failMethod(false);
  await connection.ownershipChanged();
  expect(fake.integration.registered()).toBe(true);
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

test("a rejected clear retries without another model list", async () => {
  const fake = createFakeContext({ directory: "/project" });
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  fake.integration.hideActiveStatus(true);
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true, clearRetryDelaysMs: [20] });
  await connection.register();
  await connection.signInNeeded("Sign in");
  fake.integration.failStatus(true);
  await connection.signedIn();
  fake.integration.failStatus(false);
  await waitUntil(() => fake.integration.connections[0]?.status === undefined);
  expect(fake.integration.statusAttempts).toHaveLength(3);
  connection.close();
});

test("clear retries stop after the configured delays, then models can clear it", async () => {
  const fake = createFakeContext({ directory: "/project" });
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  const warnings: string[] = [];
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: (message) => { warnings.push(message); }, isOwned: () => true, clearRetryDelaysMs: [5, 5] });
  await connection.register();
  await connection.signInNeeded("Sign in");
  fake.integration.failStatus(true);
  await connection.signedIn();
  await waitUntil(() => fake.integration.statusAttempts.length === 4);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  expect(fake.integration.statusAttempts).toHaveLength(4);
  expect(warnings).toHaveLength(1);
  fake.integration.failStatus(false);
  await connection.signedIn();
  expect(fake.integration.connections[0]?.status).toBeUndefined();
  connection.close();
});

test("a new auth report cancels a pending clear retry", async () => {
  const fake = createFakeContext({ directory: "/project" });
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true, clearRetryDelaysMs: [30] });
  await connection.register();
  await connection.signInNeeded("First");
  fake.integration.failStatus(true);
  await connection.signedIn();
  fake.integration.failStatus(false);
  await connection.signInNeeded("New");
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  expect(fake.integration.connections[0]?.status).toEqual({ status: "needs_auth", message: "New" });
  expect(fake.integration.statusAttempts).toHaveLength(3);
  connection.close();
});

test("closing cancels a pending clear retry", async () => {
  const fake = createFakeContext({ directory: "/project" });
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true, clearRetryDelaysMs: [20] });
  await connection.register();
  await connection.signInNeeded("Sign in");
  fake.integration.failStatus(true);
  await connection.signedIn();
  connection.close();
  fake.integration.failStatus(false);
  await new Promise((resolve) => { setTimeout(resolve, 40); });
  expect(fake.integration.statusAttempts).toHaveLength(2);
  expect(fake.integration.connections[0]?.status?.status).toBe("needs_auth");
});

test("a failed flag write for an observed connection is retried", async () => {
  const { fake, make } = setup();
  fake.integration.seedConnection({ type: "credential", id: "existing", label: "Existing", method: "external" });
  fake.failWrites("providerConnected");
  const connection = make();
  await connection.register();
  await connection.signedIn();
  expect(fake.integration.connections).toHaveLength(1);
  expect(fake.storage.has("providerConnected")).toBe(false);
  fake.failWrites(undefined);
  await connection.signedIn();
  await waitUntil(() => fake.storage.get("providerConnected") === true);
  expect(fake.integration.connectCalls).toHaveLength(0);
});

test("an observed connection retries recording true without another model list", async () => {
  const { first, make, restart } = locations();
  first.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  first.failWrites("providerConnected");
  const connection = createProviderConnection({ integration: first.context.integration, storage: first.context.storage, warn: () => {}, isOwned: () => true, clearRetryDelaysMs: [20] });
  await connection.register();
  await connection.signedIn();
  first.failWrites(undefined);
  await waitUntil(() => first.storage.get("providerConnected") === true);
  first.integration.removeConnections();
  connection.close();
  const fresh = restart();
  const after = make(fresh);
  await after.register();
  await after.signedIn();
  expect(fresh.integration.connectCalls).toHaveLength(0);
});

test("record retries are bounded and a later model list can record the connection", async () => {
  const fake = createFakeContext({ directory: "/project" });
  fake.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  fake.failWrites("providerConnected");
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true, clearRetryDelaysMs: [5, 5] });
  await connection.register();
  await connection.signedIn();
  await waitUntil(() => fake.writeAttempts.length === 3);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  expect(fake.writeAttempts).toHaveLength(3);
  fake.failWrites(undefined);
  await connection.signedIn();
  await waitUntil(() => fake.storage.get("providerConnected") === true);
  expect(fake.integration.connectCalls).toHaveLength(0);
  connection.close();
});

test("closing cancels a pending connection-record retry", async () => {
  const fake = createFakeContext({ directory: "/project" });
  fake.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  fake.failWrites("providerConnected");
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true, clearRetryDelaysMs: [20] });
  await connection.register();
  await connection.signedIn();
  await waitUntil(() => fake.writeAttempts.length === 1);
  connection.close();
  fake.failWrites(undefined);
  await new Promise((resolve) => { setTimeout(resolve, 40); });
  expect(fake.writeAttempts).toHaveLength(1);
  expect(fake.storage.has("providerConnected")).toBe(false);
});

test("a failed flag reservation prevents connection but permits it after restart", async () => {
  const { first, make, restart } = locations();
  first.failWrites("providerConnected");
  const a = make(first);
  await a.register();
  await a.signedIn();
  expect(first.integration.connectCalls).toHaveLength(0);
  expect(first.integration.registered()).toBe(true);
  const fresh = restart();
  const b = make(fresh);
  await b.register();
  await b.signedIn();
  expect(fresh.integration.connections).toHaveLength(1);
  expect(fresh.integration.connectCalls).toHaveLength(1);
});

test("a late pending write after its deadline is resumed after restart", async () => {
  const { first, make, restart } = locations();
  const gate = barrier();
  first.holdWrites("providerConnected", gate.until, gate.enter);
  const a = createProviderConnection({ integration: first.context.integration, storage: first.context.storage, warn: () => {}, isOwned: () => true, readDeadlineMs: 20 });
  await a.register();
  await a.signedIn();
  expect(first.integration.connectCalls).toHaveLength(0);
  expect(first.integration.registered()).toBe(true);
  gate.release();
  await waitUntil(() => first.storage.get("providerConnected") === "pending");
  const fresh = restart();
  const b = make(fresh);
  await b.register();
  await b.signedIn();
  await waitUntil(() => fresh.storage.get("providerConnected") === true);
  expect(fresh.integration.connections).toHaveLength(1);
});

test("a late pending write cannot erase a confirmed connection record", async () => {
  const { first, second, make, restart } = locations();
  const gate = barrier();
  first.holdWrites("providerConnected", gate.until, gate.enter);
  const a = createProviderConnection({ integration: first.context.integration, storage: first.context.storage, warn: () => {}, isOwned: () => true, readDeadlineMs: 20 });
  const b = createProviderConnection({ integration: second.context.integration, storage: second.context.storage, warn: () => {}, isOwned: () => true, readDeadlineMs: 20 });
  await a.register();
  await b.register();
  await a.signedIn();
  await b.signedIn();
  expect(second.integration.registered()).toBe(true);
  expect(second.integration.connectCalls).toHaveLength(0);
  gate.release();
  await waitUntil(() => first.storage.get("providerConnected") === "pending");
  const fresh = restart();
  const c = make(fresh);
  await c.register();
  await c.signedIn();
  expect(fresh.integration.connectCalls).toHaveLength(1);
  fresh.integration.removeConnections();
  const again = restart();
  const d = make(again);
  await d.register();
  await d.signedIn();
  expect(again.integration.connectCalls).toHaveLength(0);
});

test("a pending write that lands after close is resumed after restart", async () => {
  const { first, make, restart } = locations();
  const gate = barrier();
  first.holdWrites("providerConnected", gate.until, gate.enter);
  const a = make(first);
  await a.register();
  const pending = a.signedIn();
  await gate.entered;
  a.close();
  gate.release();
  await pending;
  expect(first.storage.get("providerConnected")).toBe("pending");
  const fresh = restart();
  const b = make(fresh);
  await b.register();
  await b.signedIn();
  await waitUntil(() => fresh.storage.get("providerConnected") === true);
  expect(fresh.integration.connections).toHaveLength(1);
});

test("removing an auto-connected account remains effective after restart", async () => {
  const { first, make, restart } = locations();
  const a = make(first);
  await a.register();
  await a.signedIn();
  first.integration.removeConnections();
  const fresh = restart();
  const b = make(fresh);
  await b.register();
  await b.signedIn();
  expect(fresh.integration.connectCalls).toHaveLength(0);
  expect(fresh.storage.get("providerConnected")).toBe(true);
});

test("a pending record without a connection is resumed", async () => {
  const fake = createFakeContext({ directory: "/project", seed: { providerConnected: "pending" } });
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true });
  await connection.register();
  await connection.signedIn();
  await waitUntil(() => fake.storage.get("providerConnected") === true);
  expect(fake.integration.connections).toHaveLength(1);
});

test("a pending record with an existing connection is confirmed without connecting", async () => {
  const fake = createFakeContext({ directory: "/project", seed: { providerConnected: "pending" } });
  fake.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  const connection = createProviderConnection({ integration: fake.context.integration, storage: fake.context.storage, warn: () => {}, isOwned: () => true });
  await connection.register();
  await connection.signedIn();
  await waitUntil(() => fake.storage.get("providerConnected") === true);
  expect(fake.integration.connectCalls).toHaveLength(0);
});

test("a manual connection during the pending write does not create another account", async () => {
  const { first, make } = locations();
  const gate = barrier();
  first.holdWrites("providerConnected", gate.until, gate.enter);
  const connection = make(first);
  await connection.register();
  const pending = connection.signedIn();
  await gate.entered;
  first.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  gate.release();
  await pending;
  expect(first.integration.connectCalls).toHaveLength(0);
  expect(first.integration.connections).toHaveLength(1);
});

test("a connection observed and removed during the pending write is not reconnected", async () => {
  const { first, make } = locations();
  const gate = barrier();
  first.holdWrites("providerConnected", gate.until, gate.enter);
  const connection = make(first);
  await connection.register();
  const pending = connection.signedIn();
  await gate.entered;
  first.integration.seedConnection({ type: "credential", id: "manual", label: "Manual", method: "external" });
  await connection.signInNeeded("Sign in");
  first.integration.removeConnections();
  gate.release();
  await pending;
  expect(first.integration.connectCalls).toHaveLength(0);
  expect(first.integration.connections).toHaveLength(0);
});

test("a rejected connect leaves a pending record and another location can connect", async () => {
  const { first, second, make } = locations();
  first.integration.failNextConnect();
  const a = make(first);
  const b = make(second);
  await a.register();
  await b.register();
  await a.signedIn();
  expect(first.storage.get("providerConnected")).toBe("pending");
  expect(first.integration.registered()).toBe(true);
  await b.signedIn();
  expect(second.integration.connections).toHaveLength(1);
  expect(second.integration.registered()).toBe(true);
});

test("a rejected connect cannot erase a later connection record", async () => {
  const { first, second, make, restart } = locations();
  const gate = barrier();
  first.integration.failNextConnect();
  first.holdRemoves("providerConnected", gate.until);
  const a = createProviderConnection({ integration: first.context.integration, storage: first.context.storage, warn: () => {}, isOwned: () => true, readDeadlineMs: 20 });
  const b = make(second);
  await a.register();
  await b.register();
  await a.signedIn();
  await b.signedIn();
  await waitUntil(() => second.storage.get("providerConnected") === true);
  gate.release();
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  expect(second.storage.get("providerConnected")).toBe(true);
  second.integration.removeConnections();
  const fresh = restart();
  const c = make(fresh);
  await c.register();
  await c.signedIn();
  expect(fresh.integration.connectCalls).toHaveLength(0);
});

test("a rejected connect is recoverable after restart", async () => {
  const { first, make, restart } = locations();
  first.integration.failNextConnect();
  const a = make(first);
  await a.register();
  await a.signedIn();
  expect(first.integration.registered()).toBe(true);
  expect(first.storage.get("providerConnected")).toBe("pending");
  const fresh = restart();
  const b = make(fresh);
  await b.register();
  await b.signedIn();
  expect(fresh.integration.connections).toHaveLength(1);
  expect(fresh.integration.connectCalls).toHaveLength(1);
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
  expect(fake.integration.registered()).toBe(true);
  expect(other.integration.registered()).toBe(true);
  gate.release();
  await lateFinished;
  await waitUntil(() => fake.storage.get("providerConnected") === true);
  expect(fake.integration.connectCalls.length + other.integration.connectCalls.length).toBe(1);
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
  expect(fake.integration.registered()).toBe(true);
});

test("a timed-out read keeps its integration and another location connects", async () => {
  const { first, second, make } = locations();
  const gate = barrier();
  first.integration.holdActive(gate.until, gate.enter);
  const a = createProviderConnection({ integration: first.context.integration, storage: first.context.storage, warn: () => {}, isOwned: () => true, readDeadlineMs: 20 });
  const b = make(second);
  await a.register();
  await b.register();
  const pending = a.signedIn();
  await gate.entered;
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  gate.release();
  await pending;
  expect(first.integration.registered()).toBe(true);
  await b.signedIn();
  expect(second.integration.connections).toHaveLength(1);
  expect(second.integration.registered()).toBe(true);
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

test("a rejected connect leaves another location able to connect", async () => {
  const { first, second, make } = locations();
  first.integration.failNextConnect();
  const a = make(first);
  const b = make(second);
  await a.register();
  await b.register();
  await a.signedIn();
  await b.signedIn();
  expect(second.integration.connections).toHaveLength(1);
  expect(second.integration.connectCalls).toHaveLength(1);
  expect(first.integration.registered()).toBe(true);
  expect(second.integration.registered()).toBe(true);
});

test("a timed-out write leaves an idle location registered", async () => {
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
  expect(second.integration.registered()).toBe(true);
  expect(first.integration.registered()).toBe(true);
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

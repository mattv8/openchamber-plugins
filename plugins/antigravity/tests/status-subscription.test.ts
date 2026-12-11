import { expect, mock, test } from "bun:test";

test("ready ownership selects one feed and ignores stale transitions", async () => {
  const sdk = { ...await import("@openchamber/sdk") };
  const ui = { ...await import("@openchamber/sdk/ui") };
  type Ready = (context: { directory: string | null; projectId?: string | null }) => void;
  type Directory = (value: string | null) => void;
  const readyListeners = new Set<Ready>();
  const directoryListeners = new Set<Directory>();
  const ready = (context: Parameters<Ready>[0]) => { for (const listener of readyListeners) listener(context); };
  const directory = (value: string | null) => { for (const listener of directoryListeners) listener(value); };
  let pagehide = () => {};
  let stoppedReady = 0;
  let stoppedDirectory = 0;
  let projects: (snapshot: unknown) => void = () => {};
  let alerts = 0;
  const feeds: { id: string; callback: (snapshot: unknown) => void; stopped: boolean }[] = [];
  const host = {
    onReady: (callback: Ready) => { readyListeners.add(callback); return () => { stoppedReady++; readyListeners.delete(callback); }; },
    onDirectory: (callback: Directory) => { directoryListeners.add(callback); return () => { stoppedDirectory++; directoryListeners.delete(callback); }; },
    onProjects: async (callback: typeof projects) => { projects = callback; return () => {}; },
    onSessions: async (id: string, callback: (snapshot: unknown) => void) => {
      const feed = { id, callback, stopped: false };
      feeds.push(feed);
      return () => { feed.stopped = true; };
    },
    setHeight: async () => {},
    dispose: () => { readyListeners.clear(); directoryListeners.clear(); },
  };
  const element = () => ({ id: "", append: () => {}, classList: { toggle: () => {} }, scrollHeight: 24 });
  const root = element();
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalResizeObserver = globalThis.ResizeObserver;
  Object.assign(globalThis, {
    document: { getElementById: () => root, createElement: element, documentElement: element() },
    window: { setInterval: () => 1, addEventListener: (_event: string, callback: () => void) => { pagehide = callback; } },
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  const handle = () => ({ dispose: () => {}, update: () => {} });
  mock.module("@openchamber/sdk", () => ({ connectHost: () => host }));
  mock.module("@openchamber/sdk/ui", () => ({
    applyHostReady: () => {}, mountBanner: () => { alerts++; return handle(); }, mountList: handle, mountSpinner: handle, mountText: handle,
  }));
  try {
    await import("../src/status/main.js");
    ready({ directory: "/external/tree", projectId: "owner-a" });
    directory("/external/tree");
    await Promise.resolve();
    expect(feeds.map(feed => feed.id)).toEqual(["owner-a"]);
    ready({ directory: "/external/tree", projectId: "owner-a" });
    directory("/external/tree");
    expect(feeds.map(feed => feed.id)).toEqual(["owner-a"]);
    ready({ directory: "/external/tree", projectId: "owner-b" });
    await Promise.resolve();
    expect(feeds.map(feed => feed.id)).toEqual(["owner-a", "owner-b"]);
    expect(feeds[0]!.stopped).toBe(true);
    feeds[0]!.callback({ state: "error", coverage: [], sessions: [] });
    expect(alerts).toBe(0);
    ready({ directory: "/external/tree", projectId: null });
    expect(feeds[1]!.stopped).toBe(true);
    ready({ directory: "/external/tree", projectId: "owner-c" });
    await Promise.resolve();
    expect(feeds.map(feed => feed.id)).toEqual(["owner-a", "owner-b", "owner-c"]);
    ready({ directory: "/registered/child" });
    projects({ state: "ready", projects: [{ id: "legacy", directory: "/registered" }] });
    await Promise.resolve();
    expect(feeds.map(feed => feed.id)).toEqual(["owner-a", "owner-b", "owner-c", "legacy"]);
    expect(readyListeners.size).toBe(2);
    expect(directoryListeners.size).toBe(1);
    pagehide();
    expect(stoppedReady).toBe(1);
    expect(stoppedDirectory).toBe(1);
    expect(readyListeners.size).toBe(0);
    expect(directoryListeners.size).toBe(0);
    expect(feeds[3]!.stopped).toBe(true);
  } finally {
    mock.module("@openchamber/sdk", () => sdk);
    mock.module("@openchamber/sdk/ui", () => ui);
    Object.assign(globalThis, { document: originalDocument, window: originalWindow, ResizeObserver: originalResizeObserver });
  }
});

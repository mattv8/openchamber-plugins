import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { planPermission, type PlanContext } from "../../src/plugin/acp/permission.js";

test("an outside read asks for its directory before reading", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-permission-"));
  try {
    const directory = path.join(root, "project");
    const outside = path.join(root, "outside");
    await mkdir(directory);
    await mkdir(outside);
    const file = path.join(outside, "file");
    const request: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: "t", kind: "read", title: "Read", rawInput: { Path: file } }, options: [] };
    const context = { paths: { directory, projectDirectory: directory, home: root }, shell: "/bin/sh", rules: async () => [] };
    expect(await planPermission(request, "build", context, "opencode-session")).toEqual({ kind: "checks", checks: [
      { action: "external_directory", resources: [path.join(outside, "*")], save: [path.join(outside, "*")], metadata: { filepath: file, parentDir: outside } },
      { action: "read", resources: [file], save: ["*"], metadata: { title: "Read", kind: "read", rawInput: { Path: file } } },
    ] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("plans file kinds and other targets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-files-"));
  try {
    const directory = path.join(root, "project");
    const outside = path.join(root, "outside");
    const repo = path.join(outside, "repo");
    await mkdir(directory);
    await mkdir(path.join(repo, ".git"), { recursive: true });
    const context = { paths: { directory, projectDirectory: directory, home: root }, shell: "/bin/sh", rules: async () => [] };
    const plan = (kind: "read" | "edit" | "delete" | "move" | "other", target?: string) =>
      planPermission({ sessionId: "s", toolCall: { toolCallId: "t", kind, title: "Title", ...(target ? { locations: [{ path: target }] } : {}) }, options: [] }, "build", context, "opencode-session");
    const metadata = (kind: string) => ({ title: "Title", kind, rawInput: undefined });
    const external = (folder: string, file: string, save: string) => ({ action: "external_directory", resources: [path.join(folder, "*")], save: [path.join(save, "*")], metadata: { filepath: file, parentDir: folder } });
    const file = path.join(outside, "file");
    for (const kind of ["read", "edit", "delete", "move"] as const) {
      const action = kind === "read" ? "read" : "edit";
      expect(await plan(kind, file)).toEqual({ kind: "checks", checks: [external(outside, file, outside), { action, resources: [file], save: ["*"], metadata: metadata(kind) }] });
      const repoFile = path.join(repo, "nested", "file");
      expect(await plan(kind, repoFile)).toEqual({ kind: "checks", checks: [external(path.dirname(repoFile), repoFile, repo), { action, resources: [repoFile], save: ["*"], metadata: metadata(kind) }] });
    }
    expect(await plan("read", path.join(directory, "file"))).toEqual({ kind: "checks", checks: [{ action: "read", resources: ["file"], save: ["*"], metadata: metadata("read") }] });
    expect(await plan("read")).toEqual({ kind: "checks", checks: [{ action: "external_directory", resources: ["*"], metadata: {} }, { action: "read", resources: ["Title"], save: ["*"], metadata: metadata("read") }] });
    expect(await plan("other", file)).toEqual({ kind: "checks", checks: [external(outside, file, outside), { action: "antigravity", resources: [file], save: [file], metadata: metadata("other") }] });
    expect(await plan("other")).toEqual({ kind: "checks", checks: [{ action: "antigravity", resources: ["Title"], save: ["Title"], metadata: metadata("other") }] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("checks both locations and input paths and execute locations", async () => {
  const context = { paths: { directory: "/project", projectDirectory: "/project", home: "/home" }, shell: "/bin/sh", rules: async () => [] };
  const read: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: "t", kind: "read", locations: [{ path: "/project/file" }], rawInput: { Path: "/outside/file" } }, options: [] };
  const result = await planPermission(read, "build", context, "opencode-session");
  expect(result.kind === "checks" && result.checks[0]?.resources).toEqual(["/outside/*"]);
  const execute: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: "t", kind: "execute", locations: [{ path: "/outside/file" }], rawInput: { CommandLine: "ls" } }, options: [] };
  const planned = await planPermission(execute, "build", context, "opencode-session");
  expect(planned.kind === "checks" && planned.checks[0]?.resources).toEqual(["/outside/*"]);
});

test("rejects URL-shaped paths before planning any kind and accepts Windows drive paths", async () => {
  let reads = 0;
  const context = { paths: { directory: "C:\\project", projectDirectory: "C:\\project", home: "C:\\home", rules: path.win32 }, shell: "/bin/sh", rules: async () => { reads++; return []; } };
  const calls: RequestPermissionRequest["toolCall"][] = [
    { toolCallId: "t", kind: "other", locations: [{ path: "https://example.com" }] },
    { toolCallId: "t", kind: "read", rawInput: { Path: "custom+v1://example.com/file" } },
    { toolCallId: "t", kind: "execute", locations: [{ path: "https://example.com" }], rawInput: { CommandLine: "echo '" } },
    { toolCallId: "t", kind: "fetch", locations: [{ path: "https://example.com" }] },
  ];
  for (const toolCall of calls) {
    expect(await planPermission({ sessionId: "s", toolCall, options: [] }, "build", context, "opencode-session"))
      .toEqual({ kind: "refused", reason: "unsupported-target" });
  }
  expect(reads).toBe(0);
  for (const value of ["C:\\project\\file", "C:/project/file", "C://project/file"]) {
    const request: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: "t", kind: "read", rawInput: { Path: value } }, options: [] };
    const result = await planPermission(request, "build", context, "opencode-session");
    expect(result.kind === "checks" && result.checks[0]?.action).toBe("read");
  }
});

test("refuses search and fetch without reading policy", async () => {
  for (const [kind, action] of [["search", "grep"], ["fetch", "webfetch"]] as const) {
    const request: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: "t", kind, title: "unknown" }, options: [] };
    const base = { paths: { directory: "/project", projectDirectory: "/project", home: "/home" }, shell: "/bin/sh" };
    let reads = 0;
    const policies = [
      [{ action, resource: "*", effect: "allow" as const }],
      [{ action, resource: "*", effect: "allow" as const }, { action, resource: "secret*", effect: "ask" as const }],
      [],
    ];
    for (const rules of policies) {
      expect(await planPermission(request, "build", { ...base, rules: async () => { reads++; return rules; } }, "opencode-session"))
        .toEqual({ kind: "refused", reason: "unknown-target", action });
    }
    expect(reads).toBe(0);
  }
});

test("opaque shell includes known external locations and working directory before wildcard", async () => {
  const context = { paths: { directory: "/project", projectDirectory: "/project", home: "/home" }, shell: "/bin/sh", rules: async () => [] };
  for (const [cwd, locations, expected] of [
    ["/outside", [], ["/outside/*", "*"]],
    ["/project", ["/elsewhere/file", "/elsewhere/other"], ["/elsewhere/*", "*"]],
    ["/project", ["/project/file"], ["*"]],
    ["/outside", ["/elsewhere/file", "/outside/file"], ["/outside/*", "/elsewhere/*", "*"]],
  ] as const) {
    const request: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: "t", kind: "execute", rawInput: { Cwd: cwd, CommandLine: "echo '" }, locations: locations.map((value) => ({ path: value })) }, options: [] };
    const result = await planPermission(request, "build", context, "opencode-session");
    expect(result.kind).toBe("checks");
    if (result.kind === "checks") expect(result.checks[0]).toEqual({ action: "external_directory", resources: expected, metadata: {} });
  }
});

test("plans shell commands and opaque fallbacks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agy-shell-"));
  try {
    const directory = path.join(root, "project");
    const outside = path.join(root, "outside");
    await mkdir(directory);
    await mkdir(outside);
    const context = { paths: { directory, projectDirectory: directory, home: root }, shell: "/bin/sh", rules: async () => [] };
    const run = (rawInput: Record<string, unknown>, overrides: PlanContext = context) => planPermission({ sessionId: "s", toolCall: { toolCallId: "t", kind: "execute", title: "Run", rawInput }, options: [] }, "build", overrides, "opencode-session");
    const shell = (rawInput: Record<string, unknown>, resources: string[], save: string[]) => ({ action: "shell", resources, save, metadata: { title: "Run", kind: "execute", rawInput } });
    const external = { action: "external_directory", resources: [path.join(outside, "*")], save: [path.join(outside, "*")], metadata: { filepath: outside, parentDir: outside } };
    for (const [command, resources, saves] of [
      ["ls ../outside", ["ls ../outside"], ["ls *"]],
      [`cat ${outside}/file`, [`cat ${outside}/file`], ["cat *"]],
      ["echo a && echo b", ["echo a", "echo b"], ["echo *", "echo *"]],
      ["ls > ../outside/out.txt", ["ls > ../outside/out.txt"], ["ls *"]],
      ['eval "ls ../outside"', ['eval "ls ../outside"'], ["eval *"]],
    ] as const) {
      const raw = { CommandLine: command };
      expect(await run(raw)).toEqual({ kind: "checks", checks: [shell(raw, [...resources], [...saves])] });
    }
    const cd = { CommandLine: "cd ../outside && ls" };
    expect(await run(cd)).toEqual({ kind: "checks", checks: [external, shell(cd, ["ls"], ["ls *"])] });
    const cwd = { Cwd: outside, command: ["echo", "hello"] };
    expect(await run(cwd)).toEqual({ kind: "checks", checks: [external, shell(cwd, ["echo hello"], ["echo *"])] });
    expect(await run({ CommandLine: "export X=1" })).toEqual({ kind: "checks", checks: [] });
    for (const [raw, reason, resource] of [[{ CommandLine: "echo '" }, "unterminated-quote", "echo '"], [{}, "missing-command", "Run"]] as const) {
      expect(await run(raw)).toEqual({ kind: "checks", checks: [
        { action: "external_directory", resources: ["*"], metadata: {} },
        { action: "shell", resources: [resource], metadata: { title: "Run", kind: "execute", rawInput: raw, reason } },
      ] });
    }
    const denied = { ...context, rules: async () => [{ action: "shell", resource: "rm *", effect: "deny" as const }] };
    expect(await run({ CommandLine: "echo '" }, denied)).toEqual({ kind: "refused", reason: "unterminated-quote" });
    const failed = { ...context, rules: async () => { throw new Error("failed"); } };
    expect(await run({ CommandLine: "echo '" }, failed)).toEqual({ kind: "refused", reason: "unterminated-quote" });
    const reset = { ...context, rules: async () => [{ action: "shell", resource: "rm *", effect: "deny" as const }, { action: "*", resource: "*", effect: "allow" as const }] };
    expect((await run({ CommandLine: "echo '" }, reset)).kind).toBe("checks");
  } finally { await rm(root, { recursive: true, force: true }); }
});

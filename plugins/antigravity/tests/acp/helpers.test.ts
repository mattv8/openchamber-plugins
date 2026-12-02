import { expect, test } from "bun:test";
import { resolveBinary } from "../../src/plugin/acp/binary.js";
import { childEnvironment } from "../../src/plugin/acp/child-env.js";
import { chooseOption, toPermissionCheck } from "../../src/plugin/acp/permission.js";
import { classifyFailure } from "../../src/plugin/acp/failure.js";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";

test("resolves an override without falling through when invalid", () => {
  const files = new Set(["/override", "/bin/agy", "/home/me/.local/bin/agy"]);
  const options = { env: { OPENCODE_ANTIGRAVITY_PATH: "/override", PATH: "/bin" }, platform: "linux", homedir: "/home/me", isFile: (path: string) => files.has(path) };
  expect(resolveBinary(options)).toBe("/override");
  files.delete("/override");
  expect(resolveBinary(options)).toBeUndefined();
  expect(resolveBinary({ ...options, env: { ...options.env, OPENCODE_ANTIGRAVITY_PATH: "relative" }, isFile: () => true })).toBeUndefined();
  expect(resolveBinary({ ...options, env: { PATH: "/bin" } })).toBe("/bin/agy");
  files.delete("/bin/agy");
  expect(resolveBinary({ ...options, env: { PATH: "/bin" } })).toBe("/home/me/.local/bin/agy");
  files.clear();
  expect(resolveBinary(options)).toBeUndefined();
});

test("ignores relative PATH and home entries", () => {
  const isFile = (path: string): boolean => ["agy", "bin/agy", "/good/agy"].includes(path);
  expect(resolveBinary({ env: { PATH: ".:bin" }, platform: "linux", homedir: "relative", isFile })).toBeUndefined();
  expect(resolveBinary({ env: { PATH: ".:bin:/good:/later" }, platform: "linux", homedir: "relative", isFile })).toBe("/good/agy");
});

test("uses Windows path separators and executable name", () => {
  expect(resolveBinary({ env: { PATH: "C:\\one;C:\\two" }, platform: "win32", homedir: "C:\\home", isFile: (path) => path === "C:\\two\\agy.exe" })).toBe("C:\\two\\agy.exe");
});

test("requires drive-qualified or UNC Windows paths", () => {
  const base = { platform: "win32", homedir: "relative", isFile: () => true };
  const resolve = (override: string): string | undefined => resolveBinary({ ...base, env: { OPENCODE_ANTIGRAVITY_PATH: override } });
  expect(resolve("\\tools\\agy.exe")).toBeUndefined();
  expect(resolve("C:agy.exe")).toBeUndefined();
  expect(resolve("C:\\tools\\agy.exe")).toBe("C:\\tools\\agy.exe");
  expect(resolve("\\\\server\\share\\agy.exe")).toBe("\\\\server\\share\\agy.exe");
  expect(resolveBinary({ ...base, env: { PATH: "\\bin;C:\\bin" } })).toBe("C:\\bin\\agy.exe");
  expect(resolveBinary({ ...base, env: {} })).toBeUndefined();
});

test("removes private environment prefixes case insensitively", () => {
  expect(childEnvironment({ opencode_secret: "a", OPENCHAMBER_TOKEN: "b", PATH: "/bin", GOOGLE_CLOUD_PROJECT: "x" })).toEqual({ PATH: "/bin", GOOGLE_CLOUD_PROJECT: "x" });
});

test("maps permissions and never grants persistent approval", () => {
  const request: RequestPermissionRequest = {
    sessionId: "session",
    toolCall: { toolCallId: "call", kind: "execute", title: "run", rawInput: { command: ["git", "status"] }, locations: [{ path: "/repo" }] },
    options: [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "no", name: "No", kind: "reject_always" }],
  };
  expect(toPermissionCheck(request)).toMatchObject({ action: "shell", resources: ["git status", "/repo"] });
  expect(chooseOption(request, "allow")).toEqual({ outcome: { outcome: "cancelled" } });
  expect(chooseOption(request, "reject")).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  expect(chooseOption(request, "cancel")).toEqual({ outcome: { outcome: "cancelled" } });
});

test("maps each tool kind and fallback resource", () => {
  const options: RequestPermissionRequest["options"] = [
    { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
    { optionId: "reject-always", name: "Reject always", kind: "reject_always" },
  ];
  for (const [kind, action] of [
    ["read", "read"], ["search", "grep"], ["edit", "edit"], ["delete", "edit"],
    ["move", "edit"], ["execute", "shell"], ["fetch", "webfetch"], ["other", "antigravity"],
  ] as const) {
    const request: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: "t", kind, title: "title" }, options };
    expect(toPermissionCheck(request)).toMatchObject({ action, resources: ["title"] });
    expect(chooseOption(request, "allow")).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    expect(chooseOption(request, "reject")).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  }
  expect(toPermissionCheck({ sessionId: "s", toolCall: { toolCallId: "t" }, options }).resources).toEqual(["*"]);
});

test("classifies errors without exposing arbitrary process errors", () => {
  expect(classifyFailure({ code: "ENOENT" }).reason).toBe("not-found");
  expect(classifyFailure({ code: -32000, message: "private" }).reason).toBe("auth-required");
  expect(classifyFailure({ code: -32603, message: "x".repeat(600) }).message).toBe("x".repeat(500));
  expect(classifyFailure(new Error("secret stderr")).message).not.toContain("secret stderr");
  expect(classifyFailure({ code: -32603, message: "" }).message).toBe("Antigravity returned an error. Run agy in a terminal to check the CLI and your account.");
  expect(classifyFailure({ code: "ENOENT" }).message).toBe("Antigravity CLI (agy) not found. Install it and restart OpenChamber. If agy is installed elsewhere, set OPENCODE_ANTIGRAVITY_PATH to its full path.");
});

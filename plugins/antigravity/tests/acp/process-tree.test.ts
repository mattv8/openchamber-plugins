import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { processSpawnOptions, STOP_FAILED_MESSAGE, terminateTree } from "../../src/plugin/acp/process-tree.js";

test.skipIf(process.platform === "win32")("terminates a process group and is idempotent", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { ...processSpawnOptions(), stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  const pid = child.pid;
  expect(pid).toBeDefined();
  const first = terminateTree(child, { graceMs: 30 });
  expect(terminateTree(child, { graceMs: 30 })).toBe(first);
  await first;
  expect(() => process.kill(pid!, 0)).toThrow();
});

test.skipIf(process.platform === "win32")("escalates when the child ignores SIGTERM", async () => {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { ...processSpawnOptions(), stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve, reject) => { child.stdout.once("data", () => resolve()); child.once("error", reject); });
  await terminateTree(child, { graceMs: 30 });
  expect(child.signalCode).toBe("SIGKILL");
});

test("a taskkill that fails to start is followed by a kill of the child, which then exits", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { ...processSpawnOptions(), stdio: "ignore" });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  // The default taskkill cannot start where the Windows command is missing, so the child must be killed directly.
  await terminateTree(child, { graceMs: 200, platform: "win32" });
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
});

test("a taskkill that finishes while the child keeps running rejects with the fixed message", async () => {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve, reject) => { child.stdout.once("data", () => resolve()); child.once("error", reject); });
  try {
    await expect(terminateTree(child, { graceMs: 30, platform: "win32", taskkill: async () => undefined })).rejects.toThrow(STOP_FAILED_MESSAGE);
  } finally {
    child.kill("SIGKILL");
  }
});

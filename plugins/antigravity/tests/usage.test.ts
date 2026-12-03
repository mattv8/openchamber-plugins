import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { createQuotaHandler, startQuotaService } from "../src/service/server.js";
import { readUsageReport, UsageReportError, usageDataFromOutput } from "../src/service/usage.js";

const REPORT = JSON.stringify({
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-10T11:06:28Z\n",
  command: {
    name: "usage",
    data: {
      groups: [{
        name: "Gemini Models",
        buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "2026-12-10T11:06:28Z" }],
      }],
    },
  },
});

const QUOTA_REQUEST = JSON.stringify({
  v: 1,
  requestId: "request-1",
  method: "usage.read",
  provider: "ext-antigravity",
  input: { credentials: {} },
});

const temporary: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(temporary.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

async function fakeBinary(body: string, exitCode = 0): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "antigravity-usage-"));
  temporary.push(folder);
  const file = join(folder, "agy");
  await writeFile(file, `#!/bin/sh\n${body}\nexit ${exitCode}\n`);
  await chmod(file, 0o755);
  return file;
}

async function serve(readUsage: () => Promise<import("@openchamber/sdk").QuotaProviderUsageData>): Promise<string> {
  const server = await startQuotaService({ port: 0, token: "token", readUsage });
  servers.push(server);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No test port");
  return `http://127.0.0.1:${address.port}`;
}

test("maps the CLI's weekly report to an OpenChamber usage window", () => {
  const data = usageDataFromOutput(REPORT);
  expect(data.ok).toBe(true);
  expect(data.configured).toBe(true);
  expect(data.usage?.windows.weekly?.usedPercent).toBe(0);
  expect(data.usage?.windows.weekly?.windowSeconds).toBe(7 * 24 * 60 * 60);
  expect(data.usage?.windows.weekly?.resetAt).toBe(Date.parse("2026-12-10T11:06:28Z"));
});

test("maps the remaining share to used percent and clamps it", () => {
  const report = JSON.parse(REPORT);
  report.command.data.groups[0].buckets[0].remaining_fraction = 0.42;
  expect(usageDataFromOutput(JSON.stringify(report)).usage?.windows.weekly?.usedPercent).toBeCloseTo(58, 5);
  report.command.data.groups[0].buckets[0].remaining_fraction = -1;
  expect(usageDataFromOutput(JSON.stringify(report)).usage?.windows.weekly?.usedPercent).toBe(100);
});

test("keeps model groups apart when they share a window name", () => {
  const report = JSON.parse(REPORT);
  report.command.data.groups.push({
    name: "Claude Models",
    buckets: [{ name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.25, reset_time: "2026-12-10T11:06:28Z" }],
  });
  const windows = usageDataFromOutput(JSON.stringify(report)).usage?.windows ?? {};
  expect(Object.keys(windows)).toEqual(["Gemini Models · Weekly Limit Remaining", "Claude Models · Weekly Limit Remaining"]);
  expect(windows["Gemini Models · Weekly Limit Remaining"]?.usedPercent).toBe(0);
  expect(windows["Claude Models · Weekly Limit Remaining"]?.usedPercent).toBe(75);
});

test("reports a signed-out CLI as an error without throwing", () => {
  expect(() => usageDataFromOutput(JSON.stringify({ status: "ERROR", response: "Please sign in to view account usage." })))
    .toThrow(UsageReportError);
  expect(() => usageDataFromOutput("not json")).toThrow(UsageReportError);
});

test("accepts a successful report with no quota windows", () => {
  expect(usageDataFromOutput(JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }))).toEqual({
    ok: true, configured: true, usage: { windows: {} },
  });
});

test("does not let a report write through a reserved window name", () => {
  const report = JSON.parse(REPORT);
  report.command.data.groups[0].buckets[0].window = "__proto__";
  const windows = usageDataFromOutput(JSON.stringify(report)).usage?.windows ?? {};
  expect(Object.keys(windows)).toEqual(["quota-__proto__"]);
  expect(Object.getPrototypeOf(windows)).toBe(Object.prototype);
});

test("reads usage from the configured CLI and reports its error output", async () => {
  const binary = await fakeBinary(`printf '%s\\n' '${REPORT.replace(/'/g, "'\\''")}'`);
  const runtime = { env: { OPENCODE_ANTIGRAVITY_PATH: binary }, platform: process.platform, homedir: tmpdir(), isFile: () => true };
  const data = await readUsageReport(runtime);
  expect(data.usage?.windows.weekly?.usedPercent).toBe(0);
  const failing = await fakeBinary("printf '%s\\n' 'Please sign in to view account usage.' >&2", 1);
  const error = await readUsageReport({ ...runtime, env: { OPENCODE_ANTIGRAVITY_PATH: failing } });
  expect(error.ok).toBe(false);
  expect(error.error).toBe("Please sign in to view account usage.");
});

test("reports a missing CLI instead of failing the quota call", async () => {
  const data = await readUsageReport({ env: {}, platform: process.platform, homedir: tmpdir(), isFile: () => false });
  expect(data.ok).toBe(false);
  expect(data.configured).toBe(true);
  expect(data.error).toContain("was not found");
});

test("serves health and usage with the service bearer", async () => {
  const base = await serve(async () => usageDataFromOutput(REPORT));
  const unauthorized = await fetch(`${base}/health`);
  expect(unauthorized.status).toBe(401);
  const health = await fetch(`${base}/health`, { headers: { authorization: "Bearer token" } });
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({});
  const quota = await fetch(`${base}/quota`, { method: "POST", headers: { authorization: "Bearer token" }, body: QUOTA_REQUEST });
  expect(quota.status).toBe(200);
  const result = await quota.json() as { ok: boolean; data: { usage: { windows: Record<string, unknown> } } };
  expect(result.ok).toBe(true);
  expect(result.data.usage.windows.weekly).toBeDefined();
});

test("refuses a malformed quota request and reports a failed read on the card", async () => {
  const base = await serve(async () => { throw new Error("CLI failed"); });
  const bad = await fetch(`${base}/quota`, { method: "POST", headers: { authorization: "Bearer token" }, body: "{" });
  expect(bad.status).toBe(400);
  const failed = await fetch(`${base}/quota`, { method: "POST", headers: { authorization: "Bearer token" }, body: QUOTA_REQUEST });
  expect(failed.status).toBe(200);
  expect(await failed.json()).toEqual({ ok: false, error: { message: "CLI failed", code: "USAGE_FAILED" } });
});

test("the handler is usable without a server", async () => {
  expect(typeof createQuotaHandler({ token: "token", readUsage: async () => usageDataFromOutput(REPORT) })).toBe("function");
});

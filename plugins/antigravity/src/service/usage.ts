import { spawn } from "node:child_process";
import type { QuotaProviderUsageData, QuotaProviderWindow } from "@openchamber/sdk";
import { resolveBinary } from "../plugin/acp/binary.js";
import { childEnvironment } from "../plugin/acp/child-env.js";
import { processSpawnOptions, terminateTree } from "../plugin/acp/process-tree.js";

export const USAGE_TIMEOUT_MS = 15_000;
export const USAGE_MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_ERROR_LENGTH = 2_000;
const MAX_WINDOW_NAME_LENGTH = 128;
const NOT_FOUND_MESSAGE = "The Antigravity CLI (agy) was not found, so usage is unavailable. Install it and restart OpenChamber, or add its folder to PATH.";
const TIMEOUT_MESSAGE = "The Antigravity CLI did not report usage within 15 seconds. Run agy usage in a terminal to check it.";
const UNREADABLE_MESSAGE = "The Antigravity CLI returned an unreadable usage report. Run agy usage --json in a terminal to check it.";
const EXITED_MESSAGE = "The Antigravity CLI exited before it reported usage. Run agy usage in a terminal to check it.";

export interface UsageRuntime {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly homedir: string;
  readonly isFile: (path: string) => boolean;
  /** Test seam; production uses USAGE_TIMEOUT_MS. */
  readonly timeoutMs?: number;
}

interface RawBucket {
  readonly name: string;
  readonly window: string;
  readonly baseKey: string;
  readonly usedPercent: number;
  readonly windowSeconds?: number;
  readonly resetAt?: number;
}

interface RawGroup {
  readonly name: string;
  readonly buckets: readonly RawBucket[];
}

export class UsageReportError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function windowSeconds(window: string | undefined): number | undefined {
  switch (window?.toLowerCase()) {
    case "hourly": return 60 * 60;
    case "5h": return 5 * 60 * 60;
    case "daily": return 24 * 60 * 60;
    case "weekly": return 7 * 24 * 60 * 60;
    case "monthly":
    case "monthly_total":
    case "monthly_byok": return 30 * 24 * 60 * 60;
    default: return undefined;
  }
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, MAX_WINDOW_NAME_LENGTH);
}

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function safeKey(value: string): string {
  const key = quote(value).slice(0, MAX_WINDOW_NAME_LENGTH) || "quota";
  return RESERVED_KEYS.has(key) ? `quota-${key}` : key;
}

function resetTime(value: unknown): number | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= Number.MAX_SAFE_INTEGER ? parsed : undefined;
}

function quote(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_LENGTH);
}

function failure(message: string): never {
  throw new UsageReportError(quote(message));
}

function parseGroups(value: unknown): readonly RawGroup[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): RawGroup[] => {
    if (!isObject(entry)) return [];
    const name = text(entry.name) ?? "Antigravity";
    const buckets = Array.isArray(entry.buckets) ? entry.buckets : [];
    return [{
      name,
      buckets: buckets.flatMap((bucket, index): RawBucket[] => {
        if (!isObject(bucket)) return [];
        const remaining = finiteNumber(bucket.remaining_fraction);
        const used = finiteNumber(bucket.used_fraction);
        const remainingPercent = finiteNumber(bucket.remaining_percent);
        const usedPercent = used !== undefined
          ? clampPercent(used * 100)
          : remaining !== undefined
            ? clampPercent((1 - remaining) * 100)
            : remainingPercent !== undefined
              ? clampPercent(100 - remainingPercent)
              : undefined;
        if (usedPercent === undefined) return [];
        const window = text(bucket.window);
        const id = text(bucket.id);
        const fallbackName = text(bucket.name) ?? `Bucket ${index + 1}`;
        const baseKey = window ?? id ?? slug(fallbackName) ?? "quota";
        const seconds = windowSeconds(window);
        const reset = resetTime(bucket.reset_time ?? bucket.resetAt ?? bucket.reset_at);
        return [{
          name: fallbackName,
          window: window ?? baseKey,
          baseKey,
          usedPercent,
          ...(seconds === undefined ? {} : { windowSeconds: seconds }),
          ...(reset === undefined ? {} : { resetAt: reset }),
        }];
      }),
    }];
  });
}

/** Maps the CLI's usage report to the one OpenChamber draws, or throws a message fit for the card. */
export function usageDataFromOutput(output: string): QuotaProviderUsageData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    failure(UNREADABLE_MESSAGE);
  }
  if (!isObject(parsed)) failure(UNREADABLE_MESSAGE);
  const status = text(parsed.status)?.toUpperCase();
  if (status !== undefined && status !== "SUCCESS") {
    failure(text(parsed.response) ?? text(parsed.error) ?? "The Antigravity CLI reported an error instead of usage.");
  }
  const command = isObject(parsed.command) ? parsed.command : undefined;
  const data = command && isObject(command.data) ? command.data : undefined;
  const groups = parseGroups(data?.groups);
  const baseKeys = new Map<string, number>();
  for (const group of groups) for (const bucket of group.buckets) baseKeys.set(bucket.baseKey, (baseKeys.get(bucket.baseKey) ?? 0) + 1);
  const windows: Record<string, QuotaProviderWindow> = {};
  const usedKeys = new Set<string>();
  for (const group of groups) {
    for (const bucket of group.buckets) {
      const baseIsUnique = (baseKeys.get(bucket.baseKey) ?? 0) === 1;
      const preferred = baseIsUnique ? bucket.baseKey : `${group.name} · ${bucket.name}`;
      let key = safeKey(preferred);
      for (let copy = 2; usedKeys.has(key); copy += 1) key = safeKey(`${preferred} ${copy}`);
      usedKeys.add(key);
      windows[key] = {
        usedPercent: bucket.usedPercent,
        ...(bucket.windowSeconds === undefined ? {} : { windowSeconds: bucket.windowSeconds }),
        ...(bucket.resetAt === undefined ? {} : { resetAt: bucket.resetAt }),
      };
    }
  }
  return { ok: true, configured: true, usage: { windows } };
}

function failureData(error: string): QuotaProviderUsageData {
  return { ok: false, configured: true, error: quote(error), usage: null };
}

function commandError(stderr: string, stdout: string): string {
  const message = text(stderr) ?? text(stdout);
  return message === undefined ? EXITED_MESSAGE : message.replace(/^error:\s*/i, "");
}

/** Runs `agy usage --json` and maps its report; a missing or failing CLI is reported on the card, not thrown. */
export async function readUsageReport(runtime: UsageRuntime): Promise<QuotaProviderUsageData> {
  const binary = resolveBinary(runtime);
  if (binary === undefined) return failureData(NOT_FOUND_MESSAGE);
  return await new Promise<QuotaProviderUsageData>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let exceeded = false;
    let timedOut = false;
    const finish = (result: QuotaProviderUsageData): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(binary, ["usage", "--json"], {
      env: childEnvironment(runtime.env),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...processSpawnOptions(),
    });
    const stop = (): void => {
      void terminateTree(child).catch(() => undefined);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
      finish(failureData(TIMEOUT_MESSAGE));
    }, runtime.timeoutMs ?? USAGE_TIMEOUT_MS);
    timer.unref?.();
    const collect = (chunk: Buffer, target: "stdout" | "stderr"): void => {
      if (settled || exceeded) return;
      if (stdout.length + stderr.length + chunk.length > USAGE_MAX_OUTPUT_BYTES) {
        exceeded = true;
        stop();
        finish(failureData(UNREADABLE_MESSAGE));
        return;
      }
      if (target === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => { collect(chunk, "stdout"); });
    child.stderr.on("data", (chunk: Buffer) => { collect(chunk, "stderr"); });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") finish(failureData(NOT_FOUND_MESSAGE));
      else finish(failureData(text(error.message) ?? EXITED_MESSAGE));
    });
    child.once("close", (code) => {
      if (settled || timedOut || exceeded) return;
      if (code !== 0) {
        finish(failureData(commandError(stderr, stdout)));
        return;
      }
      try {
        finish(usageDataFromOutput(stdout));
      } catch (error: unknown) {
        finish(failureData(error instanceof Error ? error.message : UNREADABLE_MESSAGE));
      }
    });
  });
}

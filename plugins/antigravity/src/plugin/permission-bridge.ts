import { randomUUID } from "node:crypto";
import type { PluginContext } from "./host.js";
import { TurnDeclined, type PermissionCheck, type SessionLayerOptions } from "./types.js";

const TOOL_ERROR = "Tool.Error";
const DECLINED_ERROR = "Permission.DeclinedError";
const TOKEN_KEY = "openchamberAntigravityRequest";
const CLEANUP_LOOKS = 5;
const CLEANUP_DELAY_MS = 200;

interface BridgeOptions {
  readonly token?: () => string;
  readonly delay?: (milliseconds: number) => Promise<void>;
}

function hasErrorName(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null
    && (("_tag" in error && error._tag === name) || ("name" in error && error.name === name));
}

function tokenKey(metadata: Record<string, unknown>): string {
  let key = TOKEN_KEY;
  while (Object.hasOwn(metadata, key)) key += "_";
  return key;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref();
  });
}

async function approvePending(
  permission: PluginContext["permission"],
  request: { sessionID: string; key: string; token: string },
  options: { settled: () => boolean; delay: (milliseconds: number) => Promise<void> },
): Promise<void> {
  try {
    for (let look = 0; look < CLEANUP_LOOKS && !options.settled(); look++) {
      const requests = await permission.list({ sessionID: request.sessionID }).catch(() => []);
      if (options.settled()) return;
      const matches = requests.filter((pending) =>
        pending.sessionID === request.sessionID && pending.metadata?.[request.key] === request.token);
      if (matches.length > 0) {
        await Promise.all(matches.map(async (pending) => {
          // Rejection cascades to other session requests; approval does not and authorizes nothing because the turn stopped, the agent was answered cancelled, and both bridge and session layer ignore late settlement.
          await permission.reply({ sessionID: request.sessionID, requestID: pending.id, decision: "once" }).catch(() => {});
        }));
        return;
      }
      if (look + 1 < CLEANUP_LOOKS) await options.delay(CLEANUP_DELAY_MS);
    }
  } catch {
    return;
  }
}

export function createPermissionBridge(permission: PluginContext["permission"], options: BridgeOptions = {}): SessionLayerOptions["askPermission"] {
  return async (check: PermissionCheck, signal: AbortSignal) => {
    if (signal.aborted) throw new DOMException("Permission interrupted", "AbortError");
    const token = (options.token ?? randomUUID)();
    const key = tokenKey(check.metadata);
    let settled = false;
    let onAbort: () => void = () => {};
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const assertion = permission.assert({
        sessionID: check.sessionID,
        action: check.action,
        resources: check.resources,
        save: check.resources,
        metadata: { ...check.metadata, [key]: token },
        ...(check.agent === undefined ? {} : { agent: check.agent }),
      }).then(
        () => { settled = true; },
        (error: unknown) => { settled = true; throw error; },
      );
      const outcome = await Promise.race([assertion.then(() => "allowed" as const), aborted]);
      if (outcome === "aborted") {
        // OpenCode may publish a permission request after the turn is interrupted.
        const cleanup = approvePending(permission, { sessionID: check.sessionID, key, token }, { settled: () => settled, delay: options.delay ?? delay });
        await Promise.race([cleanup, assertion]);
      }
      if (signal.aborted) throw new DOMException("Permission interrupted", "AbortError");
      return "allowed";
    } catch (error: unknown) {
      if (signal.aborted) throw new DOMException("Permission interrupted", "AbortError");
      if (hasErrorName(error, TOOL_ERROR)) return "denied";
      if (hasErrorName(error, DECLINED_ERROR)) throw new TurnDeclined();
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
}

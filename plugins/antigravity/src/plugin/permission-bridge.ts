import { randomUUID } from "node:crypto";
import type { PluginContext } from "./host.js";
import { planPermission, type PlanContext } from "./acp/permission.js";
import { TurnDeclined, type PermissionCheck, type PermissionOutcome, type SessionLayerOptions } from "./types.js";

const TOOL_ERROR = "Tool.Error";
const DECLINED_ERROR = "Permission.DeclinedError";
const TOKEN_KEY = "openchamberAntigravityRequest";
const CLEANUP_LOOKS = 5;
const CLEANUP_DELAY_MS = 200;

interface BridgeOptions {
  readonly token?: () => string;
  readonly delay?: (milliseconds: number) => Promise<void>;
  readonly plan?: typeof planPermission;
  readonly warn?: (message: string) => void;
}

function hasErrorName(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null
    && (("_tag" in error && error._tag === name) || ("name" in error && error.name === name));
}

function planningErrorName(error: unknown): string {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return "Error";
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

export function createPermissionBridge(permission: PluginContext["permission"], context: PlanContext, options: BridgeOptions = {}): SessionLayerOptions["askPermission"] {
  async function assertCheck(check: PermissionCheck, signal: AbortSignal): Promise<PermissionOutcome> {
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
        ...(check.save === undefined ? {} : { save: check.save }),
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
      if (hasErrorName(error, TOOL_ERROR)) {
        if (typeof error === "object" && error !== null && "error" in error && hasErrorName(error.error, "Permission.CorrectedError")) {
          const cause = error.error as { feedback?: unknown };
          const feedback = cause.feedback ?? ("message" in error ? error.message : undefined);
          if (typeof feedback === "string") return { feedback };
        }
        return "denied";
      }
      if (hasErrorName(error, DECLINED_ERROR)) throw new TurnDeclined();
      throw error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
  return async ({ sessionID, agent, request }, signal) => {
    if (signal.aborted) throw new DOMException("Permission interrupted", "AbortError");
    let plan;
    try { plan = await (options.plan ?? planPermission)(request, agent, context, sessionID); } catch (error) {
      if (signal.aborted) throw new DOMException("Permission interrupted", "AbortError");
      options.warn?.(`Antigravity: permission planning failed (${planningErrorName(error)}).`);
      return "denied";
    }
    if (signal.aborted) throw new DOMException("Permission interrupted", "AbortError");
    if (plan.kind === "refused") {
      options.warn?.(plan.reason === "unsupported-target"
        ? "Antigravity: request refused because it names a target that is not a file path."
        : plan.action
        ? `Antigravity: ${plan.action === "grep" ? "search refused because the plugin cannot see its search term" : "fetch refused because the plugin cannot see its URL"}.`
        : `Antigravity: command the scanner cannot analyze refused because a shell deny rule applies or policy could not be read (reason: ${plan.reason}).`);
      return "denied";
    }
    for (const check of plan.checks) {
      const outcome = await assertCheck({ ...check, sessionID, agent }, signal);
      if (outcome !== "allowed") return outcome;
    }
    return "allowed";
  };
}

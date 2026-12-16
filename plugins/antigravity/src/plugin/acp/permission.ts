import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { externalDirectoryRequest, resolveTarget, type PathContext, type Target } from "../permission/file-access.js";
import { hasDeny, type PermissionRule } from "../permission/policy.js";
import { scanCommand } from "../permission/shell-scan.js";
import type { PermissionCheck } from "../types.js";

export function warnRelayRefusal(warn?: (message: string) => void): void {
  try { warn?.("Antigravity: refused an MCP request that did not match the active tool bridge."); }
  catch { /* A logging failure must not delay the refusal. */ }
}

export type PlannedCheck = Omit<PermissionCheck, "sessionID" | "agent">;
export interface PlanContext {
  readonly paths: PathContext;
  readonly shell: string;
  readonly rules: (agent: string, sessionID: string) => Promise<readonly PermissionRule[]>;
}
export type PermissionPlan = { kind: "checks"; checks: PlannedCheck[] } | { kind: "refused"; reason: string; action?: "grep" | "webfetch" };

function externalCheck(targets: readonly Target[]): PlannedCheck | undefined {
  const request = externalDirectoryRequest(targets);
  if (!request) return undefined;
  const outside = targets.filter((target) => target.externalDirectory);
  const target = outside[0];
  return { ...request, metadata: outside.length === 1 && target?.externalDirectory
    ? { filepath: target.absolute, parentDir: target.externalDirectory.directory } : {} };
}

function commandOf(input: Record<string, unknown>): string | undefined {
  if (typeof input.CommandLine === "string" && input.CommandLine) return input.CommandLine;
  const command = input.command;
  if (typeof command === "string" && command) return command;
  if (Array.isArray(command) && command.length && command.every((part: unknown) => typeof part === "string")) return command.join(" ");
  return undefined;
}

export async function planPermission(request: RequestPermissionRequest, agent: string, context: PlanContext, sessionID: string): Promise<PermissionPlan> {
  const call = request.toolCall;
  const kind = call.kind ?? "other";
  const metadata = { title: call.title, kind, rawInput: call.rawInput };
  const input = typeof call.rawInput === "object" && call.rawInput !== null ? call.rawInput as Record<string, unknown> : {};
  const paths = (call.locations ?? []).map((location) => location.path).filter(Boolean);
  if (typeof input.Path === "string" && input.Path) paths.push(input.Path);
  // A one-letter scheme is a Windows drive (`C://dir`), not a URL.
  if (paths.some((value) => /^[A-Za-z][A-Za-z0-9+.-]+:\/\//.test(value))) {
    return { kind: "refused", reason: "unsupported-target" };
  }
  const checks: PlannedCheck[] = [];

  if (kind === "search" || kind === "fetch") {
    const action = kind === "search" ? "grep" : "webfetch";
    return { kind: "refused", reason: "unknown-target", action };
  }

  if (kind === "execute") {
    const command = commandOf(input);
    const cwd = typeof input.Cwd === "string" ? input.Cwd : typeof input.cwd === "string" ? input.cwd : context.paths.directory;
    const working = await resolveTarget({ path: cwd, kind: "directory" }, context.paths);
    const scan = command ? scanCommand(command, context.shell, working.absolute, { home: context.paths.home, ...(context.paths.rules ? { path: context.paths.rules } : {}) }) : { ok: false as const, reason: "missing-command" };
    if (!scan.ok) {
      let denied = true;
      try { denied = hasDeny(await context.rules(agent, sessionID), "shell"); } catch { /* Failed policy reads refuse opaque commands. */ }
      if (denied) return { kind: "refused", reason: scan.reason };
      const locations = await Promise.all((call.locations ?? []).map((location) => resolveTarget({ path: location.path }, context.paths)));
      const knownOutside = externalDirectoryRequest([working, ...locations])?.resources ?? [];
      return { kind: "checks", checks: [
        { action: "external_directory", resources: [...knownOutside, "*"], metadata: {} },
        { action: "shell", resources: [command || call.title || "*"], metadata: { ...metadata, reason: scan.reason } },
      ] };
    }
    const directories = await Promise.all(scan.directories.map((value) => resolveTarget({ path: value, base: working.absolute, kind: "directory" }, context.paths)));
    const locations = await Promise.all((call.locations ?? []).map((location) => resolveTarget({ path: location.path }, context.paths)));
    const external = externalCheck([working, ...directories, ...locations]);
    if (external) checks.push(external);
    if (scan.commands.length) checks.push({ action: "shell", resources: scan.commands.map((item) => item.resource), save: scan.commands.map((item) => item.save), metadata });
    return { kind: "checks", checks };
  }

  const resolved = await Promise.all(paths.map((value) => resolveTarget({ path: value }, context.paths)));
  const targets = [...new Map(resolved.map((target) => [target.absolute, target])).values()];
  const external = externalCheck(targets);
  if (external) checks.push(external);
  const fileKind = kind === "read" || kind === "edit" || kind === "delete" || kind === "move";
  if (fileKind && !targets.length) checks.push({ action: "external_directory", resources: ["*"], metadata: {} });
  const action = kind === "read" ? "read" : kind === "edit" || kind === "delete" || kind === "move" ? "edit" : "antigravity";
  const resources = !fileKind ? paths : targets.map((target) => target.resource);
  const actionResources = resources.length ? resources : [call.title || "*"];
  checks.push({ action, resources: actionResources, save: fileKind ? ["*"] : actionResources, metadata });
  return { kind: "checks", checks };
}

export function chooseOption(request: RequestPermissionRequest, decision: "allow" | "reject" | "cancel"): RequestPermissionResponse {
  const kinds = decision === "allow" ? ["allow_once"] : decision === "reject" ? ["reject_once", "reject_always"] : [];
  for (const kind of kinds) {
    const option = request.options.find((candidate) => candidate.kind === kind);
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

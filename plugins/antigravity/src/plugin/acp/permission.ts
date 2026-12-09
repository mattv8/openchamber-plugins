import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { externalDirectoryRequest, resolveTarget, type PathContext, type Target } from "../permission/file-access.js";
import { hasDeny, type PermissionRule } from "../permission/policy.js";
import { scanCommand } from "../permission/shell-scan.js";
import type { PermissionCheck } from "../types.js";

export type PlannedCheck = Omit<PermissionCheck, "sessionID" | "agent">;
export interface PlanContext {
  readonly paths: PathContext;
  readonly shell: string;
  readonly rules: (agent: string) => Promise<readonly PermissionRule[]>;
}
export type PermissionPlan = { kind: "checks"; checks: PlannedCheck[] } | { kind: "refused"; reason: string };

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

export async function planPermission(request: RequestPermissionRequest, agent: string, context: PlanContext): Promise<PermissionPlan> {
  const call = request.toolCall;
  const kind = call.kind ?? "other";
  const metadata = { title: call.title, kind, rawInput: call.rawInput };
  const input = typeof call.rawInput === "object" && call.rawInput !== null ? call.rawInput as Record<string, unknown> : {};
  const paths = (call.locations ?? []).map((location) => location.path).filter(Boolean);
  if (!paths.length && typeof input.Path === "string" && input.Path) paths.push(input.Path);
  const checks: PlannedCheck[] = [];

  if (kind === "fetch") {
    const locations = (call.locations ?? []).map((location) => location.path).filter(Boolean);
    const resources = locations.length ? locations : [call.title || "*"];
    return { kind: "checks", checks: [{ action: "webfetch", resources, save: resources, metadata }] };
  }

  if (kind === "execute") {
    const command = commandOf(input);
    const cwd = typeof input.Cwd === "string" ? input.Cwd : typeof input.cwd === "string" ? input.cwd : context.paths.directory;
    const working = await resolveTarget({ path: cwd, kind: "directory" }, context.paths);
    const scan = command ? scanCommand(command, context.shell, working.absolute, { home: context.paths.home, ...(context.paths.rules ? { path: context.paths.rules } : {}) }) : { ok: false as const, reason: "missing-command" };
    if (!scan.ok) {
      let denied = true;
      try { denied = hasDeny(await context.rules(agent), "shell"); } catch { /* Failed policy reads refuse opaque commands. */ }
      if (denied) return { kind: "refused", reason: scan.reason };
      return { kind: "checks", checks: [
        { action: "external_directory", resources: ["*"], metadata: {} },
        { action: "shell", resources: [command || call.title || "*"], metadata: { ...metadata, reason: scan.reason } },
      ] };
    }
    const directories = await Promise.all(scan.directories.map((value) => resolveTarget({ path: value, base: working.absolute, kind: "directory" }, context.paths)));
    const external = externalCheck([working, ...directories]);
    if (external) checks.push(external);
    if (scan.commands.length) checks.push({ action: "shell", resources: scan.commands.map((item) => item.resource), save: scan.commands.map((item) => item.save), metadata });
    return { kind: "checks", checks };
  }

  const targets = await Promise.all(paths.map((value) => resolveTarget({ path: value }, context.paths)));
  const external = externalCheck(targets);
  if (external) checks.push(external);
  const fileKind = kind === "read" || kind === "edit" || kind === "delete" || kind === "move" || kind === "search";
  if (fileKind && !targets.length) checks.push({ action: "external_directory", resources: ["*"], metadata: {} });
  const action = kind === "read" ? "read" : kind === "search" ? "grep" : kind === "edit" || kind === "delete" || kind === "move" ? "edit" : "antigravity";
  const resources = kind === "search" || !fileKind ? paths : targets.map((target) => target.resource);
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

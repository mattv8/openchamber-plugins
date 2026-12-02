import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { PermissionCheck } from "../types.js";

const ACTIONS: Readonly<Record<string, string>> = {
  read: "read", search: "grep", edit: "edit", delete: "edit", move: "edit", execute: "shell", fetch: "webfetch",
};

function commandOf(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || !("command" in input)) return undefined;
  const command = input.command;
  if (typeof command === "string" && command) return command;
  if (Array.isArray(command) && command.length > 0 && command.every((part: unknown) => typeof part === "string")) return command.join(" ");
  return undefined;
}

export function toPermissionCheck(request: RequestPermissionRequest): Omit<PermissionCheck, "sessionID" | "agent"> {
  const call = request.toolCall;
  const kind = call.kind ?? "other";
  const paths = (call.locations ?? []).map((location) => location.path).filter(Boolean);
  const command = kind === "execute" ? commandOf(call.rawInput) : undefined;
  const resources = [...(command ? [command] : []), ...paths];
  return {
    action: ACTIONS[kind] ?? "antigravity",
    resources: resources.length ? resources : [call.title || "*"],
    metadata: { title: call.title, kind, rawInput: call.rawInput },
  };
}

export function chooseOption(request: RequestPermissionRequest, decision: "allow" | "reject" | "cancel"): RequestPermissionResponse {
  const kinds = decision === "allow" ? ["allow_once"] : decision === "reject" ? ["reject_once", "reject_always"] : [];
  for (const kind of kinds) {
    const option = request.options.find((candidate) => candidate.kind === kind);
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

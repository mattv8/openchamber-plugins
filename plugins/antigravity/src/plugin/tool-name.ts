export const TOOL_NAMES = [
  "antigravity_read", "antigravity_edit", "antigravity_delete", "antigravity_move", "antigravity_search",
  "antigravity_execute", "antigravity_think", "antigravity_fetch", "antigravity_switch_mode", "antigravity_other",
] as const;

export function toolNameForKind(kind: string | undefined): string {
  const name = `antigravity_${kind}`;
  return TOOL_NAMES.find((item) => item === name) ?? "antigravity_other";
}

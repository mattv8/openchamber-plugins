import { matchWildcard } from "./shell-scan.js";

export interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "ask" | "allow" | "deny";
}

export function allowsTodos(rules: readonly PermissionRule[]): boolean {
  let allowed = false;
  for (const rule of rules) {
    if (matchWildcard("todowrite", rule.action) && matchWildcard("*", rule.resource)) allowed = rule.effect === "allow";
  }
  return allowed;
}

export function isReadOnly(rules: readonly PermissionRule[]): boolean {
  return ["edit", "shell"].every((action) => {
    let denied = false;
    for (const rule of rules) {
      if (!matchWildcard(action, rule.action)) continue;
      if (rule.effect !== "deny") denied = false;
      else if (/^\*+$/.test(rule.resource)) denied = true;
    }
    return denied;
  });
}

export function hasDeny(rules: readonly PermissionRule[], action: string): boolean {
  const reachable = new Set<PermissionRule["effect"]>(["ask"]);
  for (const rule of rules) {
    if (!matchWildcard(action, rule.action)) continue;
    if (/^\*+(?: \*)?$/.test(rule.resource)) reachable.clear();
    reachable.add(rule.effect);
  }
  return reachable.has("deny");
}

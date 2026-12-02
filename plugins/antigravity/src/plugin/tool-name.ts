import type { ToolCallReport } from "./types.js";

const TOOL_NAME_LIMIT = 128;
const FALLBACK_TOOL_NAME = "tool";

export function normalizeToolName(report: Pick<ToolCallReport, "name" | "kind">): string {
  const name = (report.name ?? report.kind ?? FALLBACK_TOOL_NAME)
    .replace(/[^A-Za-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, TOOL_NAME_LIMIT);
  return name || FALLBACK_TOOL_NAME;
}

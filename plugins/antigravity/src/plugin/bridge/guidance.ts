export type ToolGuidance = {
  execute?: string;
  catalog?: string;
  servers: readonly { name: string; instructions: string; tools: readonly string[]; namespace?: string }[];
};

export function captureToolGuidance(event: unknown): (() => ToolGuidance | undefined) | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(event, Symbol.for("@opencode/plugin/tool-guidance"));
  if (!descriptor || descriptor.enumerable || !("value" in descriptor)) return undefined;
  const value: unknown = descriptor.value;
  // The host fills the final aliases after all context hooks have run.
  return () => parseToolGuidance(value);
}

function parseToolGuidance(value: unknown): ToolGuidance | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const guidance = value as Record<string, unknown>;
  const catalog = guidance.catalog;
  const execute = guidance.execute;
  if (execute !== undefined && typeof execute !== "string") return undefined;
  if (catalog !== undefined && typeof catalog !== "string") return undefined;
  if (!Array.isArray(guidance.servers)) return undefined;
  const servers: ToolGuidance["servers"][number][] = [];
  for (const entry of guidance.servers) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const server = entry as Record<string, unknown>;
    if (typeof server.name !== "string" || typeof server.instructions !== "string" ||
        !Array.isArray(server.tools) || !server.tools.every((name: unknown) => typeof name === "string") ||
        (server.namespace !== undefined && typeof server.namespace !== "string")) return undefined;
    servers.push({ name: server.name, instructions: server.instructions, tools: [...server.tools], ...(server.namespace === undefined ? {} : { namespace: server.namespace }) });
  }
  return { ...(catalog === undefined ? {} : { catalog }), ...(execute === undefined ? {} : { execute }), servers };
}

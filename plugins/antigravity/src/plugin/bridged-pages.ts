import type { ToolEditor } from "./host.js";

const MESSAGE = "Nothing was shown: pages cannot wait for an answer through this MCP server, because Antigravity ends a tool call after 3 minutes, before most people answer. Call openchamber_render again with the same page and answerLater: true instead of awaitAnswer. The page then stays open until the user answers, and their answer reaches you as a new message in this session. Use answerLater for every page you show through this server.";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asksToWait(input: unknown): boolean {
  if (!isObject(input)) return false;
  const parameters = isObject(input.parameters) ? input.parameters : {};
  const { awaitAnswer } = { ...input, ...parameters };
  return awaitAnswer === true || awaitAnswer === "true";
}

export function protectBridgedPages(editor: ToolEditor): void {
  editor.update("openchamber_render", (tool) => {
    const execute = tool.execute;
    tool.execute = (input, context) => {
      if (context.bridged !== true || !asksToWait(input)) return execute(input, context).catch((error: unknown) => {
        if (context.signal?.aborted) throw context.signal.reason ?? error;
        throw error;
      });
      return Promise.resolve({
        content: JSON.stringify({ schemaVersion: 1, ok: false, action: "render.page", error: { message: MESSAGE, kind: "usage" } }),
        metadata: { openchamber: { schemaVersion: 1, action: "render.page", ok: false } },
      });
    };
  });
}

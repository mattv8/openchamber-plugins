import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { McpServerHttp } from "@agentclientprotocol/sdk";
import type { LanguageModelV3FunctionTool, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { authorized } from "./auth.js";
import type { ToolGuidance } from "./guidance.js";

const DEADLINE_MS = 175_000;
const MAX_BODY_BYTES = 1_048_576;
const MAX_GUIDANCE_BYTES = 65_536;
type Part = LanguageModelV3StreamPart;
type Settlement =
  | { status: "completed"; content: readonly ({ type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string })[]; metadata?: unknown }
  | { status: "error"; message: string }
  | { status: "interrupted" };
type Turn = {
  tools: readonly LanguageModelV3FunctionTool[];
  emit: (part: Part) => void;
  signal: AbortSignal;
  ready: () => boolean;
  guidance?: ToolGuidance;
};

export type Bridge = {
  offers: (serverName: string, toolName: string) => boolean;
  server: McpServerHttp & { type: "http" };
  begin: (turn: Turn) => () => void;
  directory: () => string | undefined;
  close: () => Promise<void>;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reply(response: ServerResponse, id: unknown, result: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

function fail(response: ServerResponse, id: unknown, code: number, message: string): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
}

function waitingForPage(name: string, args: Record<string, unknown>): boolean {
  if (name !== "openchamber_render") return false;
  const parameters = object(args.parameters) ? args.parameters : {};
  const value = { ...args, ...parameters }.awaitAnswer;
  return value === true || value === "true";
}

function visibleServers(turn: Turn) {
  const counts = new Map<string, number>();
  for (const tool of turn.tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  const executeName = turn.guidance ? turn.guidance.execute : "execute";
  const execute = executeName !== undefined && counts.get(executeName) === 1 ? executeName : undefined;
  const claims = new Map<string, number>();
  const namespaces = new Map<string, number>();
  for (const server of turn.guidance?.servers ?? []) {
    for (const name of new Set(server.tools)) claims.set(name, (claims.get(name) ?? 0) + 1);
    if (server.namespace) namespaces.set(server.namespace, (namespaces.get(server.namespace) ?? 0) + 1);
  }
  const servers = (turn.guidance?.servers ?? []).map((server) => ({
    server,
    direct: [...new Set(server.tools)].filter((name) => counts.get(name) === 1 && claims.get(name) === 1),
    namespace: execute && server.namespace && namespaces.get(server.namespace) === 1 ? server.namespace : undefined,
  }));
  return { execute, servers, ambiguous: counts.size !== turn.tools.length };
}

function visibleGuidance(turn: Turn | undefined): { instructions?: string; descriptions: Map<string, string> } {
  const descriptions = new Map<string, string>();
  if (!turn || turn.signal.aborted) return { descriptions };
  const { execute, servers } = visibleServers(turn);
  const sections: string[] = [];
  const notes: { direct: string[]; namespace: string | undefined; note: string; detail: string }[] = [];
  let instructionBytes = 0;
  for (const { server, direct, namespace } of servers) {
    if (!direct.length && !namespace) continue;
    const targets = [direct.length ? `Direct tools: ${direct.join(", ")}` : "", namespace ? `Code Mode namespace: ${namespace}` : ""].filter(Boolean).join(". ");
    const section = `MCP server ${server.name}. ${targets}\n${server.instructions}`;
    const sectionBytes = Buffer.byteLength(section) + (sections.length ? 2 : 0);
    if (instructionBytes + sectionBytes <= MAX_GUIDANCE_BYTES) {
      sections.push(section);
      instructionBytes += sectionBytes;
    }
    // Some clients surface only tool descriptions. Avoid repeating a server's entire inventory on every tool.
    const note = `MCP server ${server.name}:\n${server.instructions}`;
    const detail = note.length * direct.length <= 8000 ? note : `MCP server ${server.name}. See the server instructions.`;
    notes.push({ direct, namespace, note, detail });
  }
  let descriptionBytes = 0;
  const addDescription = (name: string, text: string) => {
    const bytes = Buffer.byteLength(text) + 2;
    if (descriptionBytes + bytes > MAX_GUIDANCE_BYTES) return;
    const previous = descriptions.get(name);
    descriptions.set(name, previous ? `${previous}\n\n${text}` : text);
    descriptionBytes += bytes;
  };
  if (execute) {
    addDescription(execute, 'Discover MCP tools here with `return search("keyword")` or `return search({ namespace: "server" })`. Use the exact returned path and signature before calling a tool.');
    if (turn.guidance?.catalog) addDescription(execute, turn.guidance.catalog);
  }
  for (const { direct, namespace, note, detail } of notes) {
    if (execute && namespace) addDescription(execute, note.length <= 4000 ? note : `MCP namespace: ${namespace}`);
    for (const name of direct) addDescription(name, detail);
  }
  return { ...(sections.length ? { instructions: sections.join("\n\n") } : {}), descriptions };
}

function toolDirectory(turn: Turn | undefined): string | undefined {
  if (!turn || turn.signal.aborted || !turn.guidance) return undefined;
  const { execute, servers, ambiguous } = visibleServers(turn);
  if (ambiguous) return undefined;
  const valid = (name: string) => /^[a-zA-Z0-9_.-]{1,128}$/.test(name);
  const directTools = servers.flatMap(({ direct }) => direct.filter(valid));
  const namespaces = servers.flatMap(({ namespace }) => namespace && valid(namespace) ? [namespace] : []);
  const codeMode = execute && valid(execute) && namespaces.length ? { execute, namespaces } : undefined;
  if (!directTools.length && !codeMode) return undefined;
  const result = JSON.stringify({ directTools, ...(codeMode ? { codeMode } : {}) });
  return Buffer.byteLength(result) <= 4096 ? result : undefined;
}

export async function createBridge(): Promise<Bridge> {
  const token = randomBytes(32).toString("base64url");
  const name = `opencode-${randomBytes(4).toString("hex")}`;
  let active = true;
  let current: Turn | undefined;
  const pending = new Set<() => void>();
  const requests = new Map<string | number, (() => void) | null>();

  const server = createServer((request, response) => {
    if (!authorized(request.headers.authorization ?? null, token, active)) {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST" || request.url !== "/mcp") {
      response.writeHead(405).end();
      return;
    }
    const turn = current;
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) request.destroy();
    });
    request.on("end", () => {
      if (!active || current !== turn) {
        response.writeHead(401).end();
        return;
      }
      let message: unknown;
      try { message = JSON.parse(body); } catch { fail(response, null, -32700, "Parse error"); return; }
      if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        fail(response, null, -32600, "Invalid request"); return;
      }
      const id = message.id;
      if (message.method === "notifications/initialized") { response.writeHead(202).end(); return; }
      if (message.method === "notifications/cancelled" && id === undefined) {
        const requestId = object(message.params) ? message.params.requestId : undefined;
        if (typeof requestId === "string" || typeof requestId === "number") requests.get(requestId)?.();
        response.writeHead(202).end();
        return;
      }
      if (typeof id !== "string" && typeof id !== "number") { fail(response, null, -32600, "Invalid request id"); return; }
      const reused = requests.has(id);
      if (turn) requests.set(id, null);
      if (message.method === "initialize") {
        const params = object(message.params) ? message.params : {};
        const { instructions } = visibleGuidance(turn);
        reply(response, id, { protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05", capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" }, ...(instructions ? { instructions } : {}) });
        return;
      }
      if (message.method === "tools/list") {
        const tools = turn && !turn.signal.aborted ? turn.tools : [];
        const names = new Set(tools.map((tool) => tool.name));
        if (names.size !== tools.length) { fail(response, id, -32603, "Ambiguous tools"); return; }
        const { descriptions } = visibleGuidance(turn);
        reply(response, id, { tools: tools.map(({ name: toolName, description, inputSchema }) => {
          const combined = [description, descriptions.get(toolName)].filter(Boolean).join("\n\n");
          return { name: toolName, ...(combined ? { description: combined } : {}), inputSchema };
        }) });
        return;
      }
      if (message.method !== "tools/call") { fail(response, id, -32601, "Method not found"); return; }
      if (!turn || turn.signal.aborted || !turn.ready()) { fail(response, id, -32600, "Turn is not active"); return; }
      const params = message.params;
      if (!object(params) || typeof params.name !== "string" || (params.arguments !== undefined && !object(params.arguments))) {
        fail(response, id, -32602, "Invalid arguments"); return;
      }
      if (turn.tools.filter((tool) => tool.name === params.name).length !== 1) {
        fail(response, id, -32602, "Tool is not uniquely advertised"); return;
      }
      const args = object(params.arguments) ? params.arguments : {};
      if (waitingForPage(params.name, args)) {
        const error = { schemaVersion: 1, ok: false, action: "render.page", error: { message: "Pages cannot wait for an answer through this bridge. Call again with answerLater: true.", kind: "usage" } };
        reply(response, id, { content: [{ type: "text", text: JSON.stringify(error) }], isError: true });
        return;
      }
      const controller = new AbortController();
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        turn.signal.removeEventListener("abort", cancel);
        response.removeListener("close", cancel);
        pending.delete(cancel);
        if (requests.get(id) === cancel) requests.set(id, null);
      };
      const cancel = () => {
        if (done) return;
        done = true;
        cleanup();
        controller.abort();
        fail(response, id, -32000, "Tool request withdrawn");
      };
      const timer = setTimeout(cancel, DEADLINE_MS);
      pending.add(cancel);
      if (!reused) requests.set(id, cancel);
      turn.signal.addEventListener("abort", cancel, { once: true });
      response.once("close", cancel);
      const part: Extract<Part, { type: "tool-call" }> = { type: "tool-call", toolCallId: randomUUID(), toolName: params.name, input: JSON.stringify(args) };
      Object.defineProperty(part, Symbol.for("@opencode/plugin/tool-withdrawal"), { value: controller.signal });
      Object.defineProperty(part, Symbol.for("@opencode/plugin/tool-settlement"), { value: (settlement: Settlement) => {
        if (done) return;
        done = true;
        cleanup();
        if (settlement.status === "completed") {
          const content = settlement.content.map((item) => item.type === "text" ? item : { type: "resource_link", uri: item.uri, mimeType: item.mime, name: item.name ?? item.uri });
          reply(response, id, { content, ...(settlement.metadata === undefined ? {} : { _meta: settlement.metadata }) });
        } else {
          reply(response, id, { content: [{ type: "text", text: settlement.status === "error" ? settlement.message : "Tool interrupted" }], isError: true });
        }
      } });
      try { turn.emit(part); } catch { cancel(); }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Bridge listener has no TCP address");
  return {
    server: { type: "http", name, url: `http://127.0.0.1:${address.port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${token}` }] },
    offers(serverName, toolName) {
      if (!active || serverName !== name || !current || current.signal.aborted || !current.ready()) return false;
      return current.tools.filter((tool) => tool.name === toolName).length === 1;
    },
    directory() {
      return toolDirectory(current);
    },
    begin(turn) {
      if (!active || current) throw new Error("Bridge already has an active turn");
      const binding = { ...turn };
      requests.clear();
      current = binding;
      return () => {
        if (current !== binding) return;
        current = undefined;
        for (const cancel of [...pending]) cancel();
      };
    },
    async close() {
      if (!active) return;
      active = false;
      current = undefined;
      for (const cancel of [...pending]) cancel();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readQuotaProviderRequest, type QuotaProviderUsageData } from "@openchamber/sdk";

export const QUOTA_BODY_MAX_BYTES = 64 * 1024;
const ERROR_MAX_LENGTH = 2_000;

export interface QuotaServiceOptions {
  readonly token: string;
  readonly readUsage: () => Promise<QuotaProviderUsageData>;
  readonly bodyMaxBytes?: number;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  response.end(payload);
}

function authorized(request: IncomingMessage, token: string): boolean {
  return request.headers.authorization === `Bearer ${token}`;
}

function readBody(request: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        finish(null);
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => { finish(Buffer.concat(chunks).toString("utf8")); });
    request.on("error", () => { finish(null); });
  });
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : "The Antigravity CLI usage report could not be read.";
  return message.slice(0, ERROR_MAX_LENGTH);
}

async function handle(request: IncomingMessage, response: ServerResponse, options: QuotaServiceOptions): Promise<void> {
  if (!authorized(request, options.token)) {
    send(response, 401, { error: { message: "Unauthorized" } });
    return;
  }
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (path === "/health") {
    if (request.method !== "GET") {
      send(response, 405, { error: { message: "Method not allowed" } });
      return;
    }
    send(response, 200, {});
    return;
  }
  if (path !== "/quota") {
    send(response, 404, { error: { message: "Not found" } });
    return;
  }
  if (request.method !== "POST") {
    send(response, 405, { error: { message: "Method not allowed" } });
    return;
  }
  const body = await readBody(request, options.bodyMaxBytes ?? QUOTA_BODY_MAX_BYTES);
  if (body === null) {
    send(response, 413, { error: { message: "The quota request is too large." } });
    return;
  }
  const parsed = readQuotaProviderRequest(body);
  if (parsed === null) {
    send(response, 400, { error: { message: "The quota request does not parse." } });
    return;
  }
  try {
    const data = await options.readUsage();
    send(response, 200, { ok: true, data });
  } catch (error: unknown) {
    send(response, 200, { ok: false, error: { message: messageOf(error), code: "USAGE_FAILED" } });
  }
}

export function createQuotaHandler(options: QuotaServiceOptions): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response): void => {
    void handle(request, response, options).catch((error: unknown) => {
      if (!response.headersSent) send(response, 500, { error: { message: messageOf(error) } });
      else response.end();
    });
  };
}

export function startQuotaService(options: QuotaServiceOptions & { readonly port: number }): Promise<Server> {
  const server = createServer(createQuotaHandler(options));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

import { request } from "node:http";
import type { PageAnswer } from "./types.js";

type Mode = "verify" | "claim";
type Status = "verified" | "claimed" | "consumed" | "unmatched";
export interface Result { readonly messageID: string; readonly status: Status }

const FAILURE = "Page answer delivery could not be confirmed. Please resend if needed.";
const TIMEOUT_MS = 5_000;
const RESPONSE_LIMIT = 16_384;

function parseResults(value: unknown, mode: Mode, answers: readonly PageAnswer[]): Result[] {
  if (typeof value !== "object" || value === null || Object.keys(value).join() !== "results" || !("results" in value) || !Array.isArray(value.results) || value.results.length !== answers.length) throw new Error(FAILURE);
  return value.results.map((item: unknown, index: number) => {
    if (typeof item !== "object" || item === null || Object.keys(item).sort().join() !== "messageID,status" || !("messageID" in item) || !("status" in item)
      || item.messageID !== answers[index]?.messageID || ![mode === "verify" ? "verified" : "claimed", "consumed", "unmatched"].includes(item.status as string)) throw new Error(FAILURE);
    return item as Result;
  });
}

export function createPageAnswers(env: Readonly<Record<string, string | undefined>>) {
  return async (mode: Mode, sessionID: string, answers: readonly PageAnswer[], signal?: AbortSignal): Promise<Result[]> => {
    try {
      const rawURL = env.OPENCHAMBER_AGENT_TOOL_URL ?? "";
      if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]+\/api\/openchamber\/agent-tool$/.test(rawURL)) throw new Error(FAILURE);
      const url = new URL(rawURL);
      const token = env.OPENCHAMBER_AGENT_TOOL_TOKEN;
      if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash
        || url.pathname !== "/api/openchamber/agent-tool" || !token || !sessionID || answers.length < 1 || answers.length > 50) throw new Error(FAILURE);
      const body = JSON.stringify({ pageAnswer: { mode, sessionID, answers } });
      return await new Promise<Result[]>((resolve, reject) => {
        const deadline = AbortSignal.timeout(TIMEOUT_MS);
        const req = request(url, { method: "POST", agent: false, signal: signal ? AbortSignal.any([signal, deadline]) : deadline, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } }, (res) => {
          if (res.statusCode !== 200) { res.resume(); reject(new Error(FAILURE)); return; }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > RESPONSE_LIMIT) { req.destroy(); reject(new Error(FAILURE)); return; }
            chunks.push(chunk);
          });
          res.on("error", () => reject(new Error(FAILURE)));
          res.on("end", () => {
            try { resolve(parseResults(JSON.parse(Buffer.concat(chunks).toString("utf8")), mode, answers)); }
            catch { reject(new Error(FAILURE)); }
          });
        });
        req.setTimeout(TIMEOUT_MS, () => req.destroy());
        req.on("error", () => reject(new Error(FAILURE)));
        req.end(body);
      });
    } catch {
      throw new Error(FAILURE);
    }
  };
}

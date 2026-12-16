import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import * as pages from "../src/plugin/page-answers.js";

test("the managed callback verifies and claims only an exact response", async () => {
  const received: unknown[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { pageAnswer: { mode: string } };
      received.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ results: [{ messageID: "m", status: body.pageAnswer.mode === "verify" ? "verified" : "claimed" }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("listener missing");
    const callback = pages.createPageAnswers({ OPENCHAMBER_AGENT_TOOL_URL: `http://127.0.0.1:${address.port}/api/openchamber/agent-tool`, OPENCHAMBER_AGENT_TOOL_TOKEN: randomUUID() });
    const answer = { messageID: "m", callID: "c", sha256: "a".repeat(64) };
    expect(await callback("verify", "s", [answer])).toEqual([{ messageID: "m", status: "verified" }]);
    expect(await callback("claim", "s", [answer])).toEqual([{ messageID: "m", status: "claimed" }]);
    expect(received).toEqual([{ pageAnswer: { mode: "verify", sessionID: "s", answers: [answer] } }, { pageAnswer: { mode: "claim", sessionID: "s", answers: [answer] } }]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("redirects and malformed callback responses fail closed without exposing the token", async () => {
  let redirectTargetHit = false;
  const server = createServer((req, res) => {
    if (req.url === "/target") { redirectTargetHit = true; res.end(); return; }
    res.writeHead(302, { location: "/target" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("listener missing");
    const secret = randomUUID();
    const callback = pages.createPageAnswers({ OPENCHAMBER_AGENT_TOOL_URL: `http://127.0.0.1:${address.port}/api/openchamber/agent-tool`, OPENCHAMBER_AGENT_TOOL_TOKEN: secret });
    const result = await callback("verify", "s", [{ messageID: "m", callID: "c", sha256: "a".repeat(64) }]).catch((error: Error) => error);
    expect(result).toBeInstanceOf(Error);
    expect(String(result)).not.toContain(secret);
    expect(redirectTargetHit).toBe(false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a non-loopback callback is refused before connecting", async () => {
  const callback = pages.createPageAnswers({ OPENCHAMBER_AGENT_TOOL_URL: "http://example.invalid/api/openchamber/agent-tool", OPENCHAMBER_AGENT_TOOL_TOKEN: randomUUID() });
  await expect(callback("verify", "s", [{ messageID: "m", callID: "c", sha256: "a".repeat(64) }])).rejects.toThrow("could not be confirmed");
});

test("extra fields, wrong IDs, and a claim status on verification are rejected", async () => {
  const responses = [
    { results: [{ messageID: "m", status: "verified" }], extra: true },
    { results: [{ messageID: "other", status: "verified" }] },
    { results: [{ messageID: "m", status: "claimed" }] },
  ];
  const server = createServer((_request, response) => {
    response.writeHead(200);
    response.end(JSON.stringify(responses.shift()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("listener missing");
    const callback = pages.createPageAnswers({ OPENCHAMBER_AGENT_TOOL_URL: `http://127.0.0.1:${address.port}/api/openchamber/agent-tool`, OPENCHAMBER_AGENT_TOOL_TOKEN: randomUUID() });
    const answer = { messageID: "m", callID: "c", sha256: "a".repeat(64) };
    for (let index = 0; index < 3; index++) await expect(callback("verify", "s", [answer])).rejects.toThrow("could not be confirmed");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.each(["verify", "claim"] as const)("aborting a stalled %s callback ends the request promptly", async (mode) => {
  let started!: () => void;
  const received = new Promise<void>((resolve) => { started = resolve; });
  const server = createServer((_request, response) => {
    response.on("error", () => {});
    started();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("listener missing");
    const callback = pages.createPageAnswers({ OPENCHAMBER_AGENT_TOOL_URL: `http://127.0.0.1:${address.port}/api/openchamber/agent-tool`, OPENCHAMBER_AGENT_TOOL_TOKEN: randomUUID() });
    const controller = new AbortController();
    const result = callback(mode, "s", [{ messageID: "m", callID: "c", sha256: "a".repeat(64) }], controller.signal).then(() => "resolved", () => "rejected");
    await received;
    controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([result, new Promise<string>((resolve) => { timer = setTimeout(() => resolve("timeout"), 1000); })]);
      expect(outcome).toBe("rejected");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

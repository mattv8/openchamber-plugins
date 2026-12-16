import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { accessSync, constants, mkdirSync, statSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { createGitFixture } from '../scripts/fixtures.js';
import type { HostScenario } from './types.js';

type LogRecord = { method: string; params: { pid?: number; argv?: unknown; prompt?: unknown } };
type HandoffRequest = { method: string; path: string; body: unknown };
const handoffServers = new Map<string, { server: ReturnType<typeof Bun.serve>; requests: HandoffRequest[] }>();

function assertHandoffRequest(body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Handoff request body is not an object');
  const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> }).messages;
  if (!Array.isArray(messages)) throw new Error('Handoff request has no messages');
  let found = false;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as Array<{ type?: string; text?: string }>) {
      if (block.type === 'server_tool_use' || block.type === 'tool_use' || block.type === 'tool_result' || block.type?.endsWith('_tool_result')) {
        throw new Error(`Handoff request contains ${block.type}`);
      }
      if (message.role === 'assistant' && block.type === 'text' && block.text?.includes('Antigravity tool antigravity_read')) found = true;
    }
  }
  if (!found) throw new Error('Handoff request lacks the Antigravity Read tool text');
}

function hasUserText(body: unknown, text: string): boolean {
  const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> } | null)?.messages;
  return Array.isArray(messages) && messages.some((message) => message.role === 'user' && Array.isArray(message.content)
    && (message.content as Array<{ type?: string; text?: string }>).some((block) => block.type === 'text' && block.text?.includes(text) === true));
}

const logPath = (root: string): string => join(root, 'fake-agent.log');
async function records(root: string): Promise<LogRecord[]> {
  const text = await readFile(logPath(root), 'utf8');
  return text.trim().split('\n').map((line) => JSON.parse(line) as LogRecord);
}

export function hasExecutableAgy(folder: string): boolean {
  const candidate = join(folder, 'agy');
  try {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Builds a PATH that starts with the stand-in folder and drops every inherited folder holding an
 * executable agy, so the real CLI cannot be found through PATH. The Bun folder is kept (or added)
 * because the stand-in's shebang resolves bun through PATH.
 */
export function controlledPath(
  inherited: string,
  standInFolder: string,
  hasAgy: (folder: string) => boolean,
  bunFolder: string = dirname(process.execPath),
): string {
  const kept = inherited.split(delimiter).filter((folder) => folder.length > 0 && !hasAgy(folder));
  const folders = [standInFolder, ...kept];
  if (!folders.includes(bunFolder) && !hasAgy(bunFolder)) folders.push(bunFolder);
  return folders.join(delimiter);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone between the check and the signal.
  }
}

async function waitForExit(pids: number[], timeoutMs: number): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  let alive = pids.filter(isAlive);
  while (alive.length && Date.now() < deadline) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    alive = alive.filter(isAlive);
  }
  return alive;
}

export const antigravityScenario: HostScenario = {
  pluginId: 'antigravity',
  sessionTitle: 'Antigravity verification',
  sessionByUrl: true,
  environment: ({ root }) => {
    // The stand-in is the only agy this run can reach through PATH; the real CLI lives in the user's PATH folders.
    const standInFolder = join(root, 'agy-bin');
    mkdirSync(standInFolder, { recursive: true });
    symlinkSync(resolve(import.meta.dir, '../../plugins/antigravity/tests/fixtures/fake-agent.ts'), join(standInFolder, 'agy'));
    return {
      OPENCODE_CONFIG: undefined,
      PATH: controlledPath(process.env.PATH ?? '', standInFolder, hasExecutableAgy),
      OPENCODE_ANTIGRAVITY_PATH: resolve(import.meta.dir, '../../plugins/antigravity/tests/fixtures/fake-agent.ts'),
      FAKE_AGY_LOG: logPath(root),
      FAKE_AGY_STATE: join(root, 'fake-agent-state.json'),
      FAKE_AGY_MODE: 'embedded-context',
    };
  },
  async prepareFixture(root) {
    const fixture = await createGitFixture(root);
    await mkdir(join(dirname(fixture), 'outside'), { recursive: true });
    await writeFile(join(dirname(fixture), 'outside', 'info.txt'), 'outside fixture\n');
    const requests: HandoffRequest[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const body: unknown = await request.json().catch(() => null);
        requests.push({ method: request.method, path, body });
        if (request.method !== 'POST' || path !== '/v1/messages') return new Response('Not found', { status: 404 });
        const reply = '## Objective\n- Handoff reply';
        const message = { id: 'msg_handoff', type: 'message', role: 'assistant', model: 'claude-handoff', content: [{ type: 'text', text: reply }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 } };
        if ((body as { stream?: boolean } | null)?.stream === false) return Response.json(message);
        const events = [
          ['message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
          ['message_stop', { type: 'message_stop' }],
        ];
        return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    handoffServers.set(dirname(root), { server, requests });
    try {
      await writeFile(join(fixture, 'opencode.json'), JSON.stringify({
        permissions: [
          { action: 'shell', resource: '*', effect: 'ask' },
          { action: 'external_directory', resource: '*', effect: 'ask' },
        ],
        providers: { handoff: { package: '@opencode/ai/providers/anthropic-compatible', settings: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'handoff-test' }, models: { 'claude-handoff': { name: 'Claude Handoff', limit: { context: 200000, output: 8192 } } } } },
      }));
    } catch (error) {
      await server.stop(true);
      handoffServers.delete(dirname(root));
      throw error;
    }
    return fixture;
  },
  assertInstalled(guest) {
    if (guest.id !== 'antigravity' || guest.entry || guest.pageEntry || guest.statusEntry !== 'dist/status/long-running.html') throw new Error('Antigravity must contribute only the long-running tools status entry.');
    const requested = guest.capabilities?.requested ?? [];
    if (requested.length !== 2 || !requested.includes('opencodePlugin') || !requested.includes('sessions')) throw new Error(`Unexpected Antigravity capabilities: ${JSON.stringify(requested)}`);
  },
  async verify({ page, evidenceRoot, root, fixture }) {
    const failures: string[] = [];
    await mkdir(evidenceRoot, { recursive: true });
    const check = async (name: string, action: () => Promise<void>) => {
      try { await action(); } catch (error) { failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); }
    };
    await check('long-running tools status section', async () => {
      const workStatusToggle = page.getByRole('button', { name: 'Toggle work-status panel' });
      const wasOpen = await workStatusToggle.getAttribute('aria-pressed') === 'true';
      try {
        if (!wasOpen) await workStatusToggle.click({ timeout: 30_000 });
        const workStatus = page.getByRole('complementary', { name: 'Work status' });
        const toggle = workStatus.getByRole('button', { name: 'Long-running tools', exact: true });
        const section = toggle.locator('xpath=ancestor::section');
        await section.waitFor({ state: 'visible', timeout: 30_000 });
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
        const iframe = section.locator('iframe');
        await section.frameLocator('iframe').getByText('No long-running tools', { exact: true }).waitFor({ state: 'visible', timeout: 30_000 });
        let previous = 0;
        let settled = false;
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const height = (await iframe.boundingBox())?.height ?? 0;
          if (height === previous && height >= 24 && height <= 480) { settled = true; break; }
          previous = height;
          await page.waitForTimeout(250);
        }
        if (!settled) throw new Error(`Long-running tools frame height did not settle within 24–480 px: ${previous}`);
      } finally {
        if (!wasOpen) await workStatusToggle.click({ timeout: 30_000 }).catch(() => {});
      }
    });
    let modelSelected = false;
    await check('model discovery and selection', async () => {
      await page.locator('main').getByRole('button', { name: /Big Pickle|Antigravity|Gemini|Claude|Orchestrator/ }).first().click({ timeout: 60_000 });
      await page.getByRole('combobox', { name: 'Search models' }).fill('antigravity');
      await page.getByText('Google Antigravity', { exact: true }).first().waitFor({ timeout: 60_000 });
      await page.getByRole('option', { name: /^Gemini 4 Neon/ }).click({ timeout: 60_000 });
      modelSelected = true;
    });
    // Cleanup only: never throws, so it cannot replace the failure that triggered it.
    const closeSettings = async () => {
      const close = page.getByRole('button', { name: 'Close settings' });
      if (await close.isVisible().catch(() => false)) await close.click({ timeout: 30_000 }).catch(() => {});
      await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 30_000 }).catch(() => {});
    };
    const send = async (text: string) => {
      const box = page.locator('main textarea, main [contenteditable=true]').first();
      await box.click();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
    };
    await check('tool turn and Read row', async () => {
      if (!modelSelected) throw new Error('Antigravity model was not selected');
      await send('[tool] read it');
      await page.getByText('echo: [tool] read it', { exact: false }).first().waitFor({ timeout: 60_000 });
      const row = page.locator('main').getByText('Read', { exact: true }).first();
      if (!await row.isVisible()) {
        const group = page.getByRole('button', { name: /^Ran \d+ commands?/ }).first();
        await group.click({ timeout: 30_000 });
      }
      await row.waitFor({ timeout: 30_000 });
    });
    await check('permission turn', async () => {
      if (!modelSelected) throw new Error('Antigravity model was not selected');
      await send('[permission:execute] run it');
      await page.getByText('Permission required', { exact: false }).first().waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: /^Allow once/ }).first().click({ timeout: 30_000 });
      await page.getByText('permission: allow_once', { exact: false }).first().waitFor({ timeout: 60_000 });
    });
    const sessionResponse = await page.request.get(new URL(`/api/session?directory=${encodeURIComponent(fixture)}`, page.url()).toString());
    const sessionPayload: unknown = await sessionResponse.json();
    const sessionData = Array.isArray(sessionPayload) ? sessionPayload : (sessionPayload as { data?: unknown }).data;
    const sessionId = Array.isArray(sessionData) ? sessionData.find((entry) => entry.title === 'Antigravity verification')?.id as string | undefined : undefined;
    const pending = async () => {
      if (!sessionId) throw new Error(`Fixture session not found: ${JSON.stringify(sessionPayload)}`);
      const response = await page.request.get(new URL(`/api/session/${encodeURIComponent(sessionId)}/permission?directory=${encodeURIComponent(fixture)}`, page.url()).toString());
      if (!response.ok()) throw new Error(`Permission list returned ${response.status()}`);
      const payload: unknown = await response.json();
      const data = Array.isArray(payload) ? payload : (payload as { data?: unknown }).data;
      if (!Array.isArray(data)) throw new Error(`Unexpected permission list: ${JSON.stringify(payload)}`);
      return data as Array<{ id: string; action: string; resources: string[]; save?: string[]; metadata?: Record<string, unknown> }>;
    };
    const request = async (permission: string, patterns: string[]) => {
      const requests = await pending();
      const item = requests[0];
      if (requests.length !== 1 || !item || item.action !== permission || JSON.stringify(item.resources) !== JSON.stringify(patterns)) {
        throw new Error(`Unexpected pending permission: ${JSON.stringify(requests)}`);
      }
      return item;
    };
    const external = async (screenshot: string) => {
      await page.getByText('Access files outside the project', { exact: false }).last().waitFor({ timeout: 60_000 });
      const item = await request('external_directory', [`${join(dirname(fixture), 'outside')}/*`]);
      if (item.save?.length !== 1 || !item.save[0]?.endsWith('/*')) throw new Error(`Unexpected save patterns: ${JSON.stringify(item.save)}`);
      await page.screenshot({ path: join(evidenceRoot, screenshot), fullPage: true });
      await page.getByRole('button', { name: /^Allow once/ }).last().click({ timeout: 30_000 });
    };
    await check('outside read', async () => {
      await send('[agy-read:../outside/info.txt] read outside');
      await external('antigravity-outside-read.png');
      await page.getByText('permission: allow_once', { exact: false }).nth(1).waitFor({ timeout: 60_000 });
      if ((await pending()).length) throw new Error('Unexpected second permission after outside read');
    });
    await check('outside command', async () => {
      await send('[agy-run:cd ../outside && ls] list outside');
      await external('antigravity-outside-command.png');
      await page.getByText('Permission required', { exact: false }).last().waitFor({ timeout: 60_000 });
      await request('shell', ['ls']);
      await page.screenshot({ path: join(evidenceRoot, 'antigravity-outside-shell.png'), fullPage: true });
      await page.getByRole('button', { name: /^Allow once/ }).last().click({ timeout: 30_000 });
      await page.getByText('permission: allow_once', { exact: false }).nth(2).waitFor({ timeout: 60_000 });
    });
    await check('unreadable command', async () => {
      await send("[agy-run:echo 'unterminated] check quoting");
      await page.getByText('Access files outside the project', { exact: false }).last().waitFor({ timeout: 60_000 });
      const externalRequest = await request('external_directory', ['*']);
      if (externalRequest.save?.length) throw new Error(`Unexpected save patterns: ${JSON.stringify(externalRequest.save)}`);
      await page.screenshot({ path: join(evidenceRoot, 'antigravity-unreadable-external.png'), fullPage: true });
      await page.getByRole('button', { name: /^Allow once/ }).last().click({ timeout: 30_000 });
      await page.getByText('Permission required', { exact: false }).last().waitFor({ timeout: 60_000 });
      const shellRequest = await request('shell', ["echo 'unterminated"]);
      if (shellRequest.save?.length || !shellRequest.metadata?.reason) throw new Error(`Unexpected shell request: ${JSON.stringify(shellRequest)}`);
      await page.screenshot({ path: join(evidenceRoot, 'antigravity-unreadable-shell.png'), fullPage: true });
      await page.getByRole('button', { name: /^Allow once/ }).last().click({ timeout: 30_000 });
      await page.getByText('permission: allow_once', { exact: false }).nth(3).waitFor({ timeout: 60_000 });
    });
    await check('deny feedback', async () => {
      await send('[agy-run:rm -rf build] clean up');
      await page.getByText('Permission required', { exact: false }).last().waitFor({ timeout: 60_000 });
      const item = await request('shell', ['rm -rf build']);
      await page.screenshot({ path: join(evidenceRoot, 'antigravity-deny-feedback.png'), fullPage: true });
      const response = await page.request.post(new URL(`/api/session/${encodeURIComponent(sessionId!)}/permission/${encodeURIComponent(item.id)}/reply?directory=${encodeURIComponent(fixture)}`, page.url()).toString(), {
        data: { decision: 'reject', message: 'Leave the build folder alone.' },
      });
      if (!response.ok()) throw new Error(`Permission reply returned ${response.status()}`);
      await page.getByText('echo: Leave the build folder alone.', { exact: false }).waitFor({ timeout: 60_000 });
    });
    const handoff = handoffServers.get(root);
    const messageRequests = () => (handoff?.requests ?? []).filter((entry) => entry.method === 'POST' && entry.path === '/v1/messages');
    const saveHandoff = async () => writeFile(join(evidenceRoot, 'antigravity-handoff-requests.json'), JSON.stringify(handoff?.requests ?? [], null, 2));
    await check('switch to another provider', async () => {
      if (!handoff) throw new Error('Handoff server is unavailable');
      try {
        await page.locator('main').getByRole('button', { name: /Big Pickle|Antigravity|Gemini|Claude|Orchestrator/ }).last().click({ timeout: 60_000 });
        await page.getByRole('combobox', { name: 'Search models' }).fill('Handoff');
        await page.getByRole('option', { name: /^Claude Handoff/ }).click({ timeout: 60_000 });
        await send('[handoff] what did you run?');
        try {
          await page.getByText('Handoff reply', { exact: false }).first().waitFor({ timeout: 60_000 });
        } catch (error) {
          throw new Error(`${String(error)}\n${await page.locator('main').innerText()}`);
        }
        const requests = messageRequests();
        if (!requests.some((entry) => hasUserText(entry.body, '[handoff] what did you run?'))) throw new Error('The handoff prompt did not reach the provider');
        requests.forEach((entry) => assertHandoffRequest(entry.body));
      } finally {
        await saveHandoff();
      }
    });
    await check('return to Antigravity with provider history', async () => {
      await page.locator('main').getByRole('button', { name: /Big Pickle|Antigravity|Gemini|Claude|Orchestrator/ }).last().click({ timeout: 60_000 });
      await page.getByRole('combobox', { name: 'Search models' }).fill('antigravity');
      await page.getByRole('option', { name: /^Gemini 4 Neon/ }).last().click({ timeout: 60_000 });
      const before = (await records(root)).filter((entry) => entry.method === 'session/prompt').length;
      const prompt = '[return] continue this conversation';
      await send(prompt);
      await page.getByText(`echo: ${prompt}`, { exact: false }).waitFor({ timeout: 60_000 });
      const afterReturn = (await records(root)).filter((entry) => entry.method === 'session/prompt').slice(before);
      if (afterReturn.length !== 1 || !Array.isArray(afterReturn[0]?.params.prompt)) throw new Error('Expected one return prompt');
      const parts = afterReturn[0].params.prompt as Array<{ type?: string; text?: string; resource?: { uri?: string; text?: string } }>;
      const history = parts.filter((part) => part.type === 'resource' && part.resource?.uri === 'openchamber://context/conversation-history.json');
      if (history.length !== 1 || parts.filter((part) => part.type === 'resource').length !== 1) throw new Error(`Expected one history resource: ${JSON.stringify(parts)}`);
      const historyText = history[0]?.resource?.text;
      if (typeof historyText !== 'string') throw new Error('History resource has no text');
      JSON.parse(historyText);
      if (!historyText.includes('[handoff] what did you run?') || !historyText.includes('Handoff reply')) throw new Error('History lacks the handoff user message or reply');
      if (historyText.includes(prompt) || parts.filter((part) => part.type === 'text' && part.text === prompt).length !== 1 || parts.filter((part) => part.type === 'text').length !== 1) throw new Error('Return request must occur once as text only');

      const next = '[return] next unchanged turn';
      await send(next);
      await page.getByText(`echo: ${next}`, { exact: false }).waitFor({ timeout: 60_000 });
      const afterNext = (await records(root)).filter((entry) => entry.method === 'session/prompt').slice(before + 1);
      const nextParts = afterNext[0]?.params.prompt;
      if (afterNext.length !== 1 || !Array.isArray(nextParts) || nextParts.length !== 1 || nextParts[0]?.type !== 'text' || nextParts[0]?.text !== next || Object.keys(nextParts[0]).length !== 2) throw new Error('Unchanged turn must contain only its text');
    });
    await check('handoff compaction', async () => {
      if (!handoff || !sessionId) throw new Error('Handoff server or session is unavailable');
      await page.locator('main').getByRole('button', { name: /Big Pickle|Antigravity|Gemini|Claude|Orchestrator/ }).last().click({ timeout: 60_000 });
      await page.getByRole('combobox', { name: 'Search models' }).fill('Handoff');
      await page.getByRole('option', { name: /^Claude Handoff/ }).last().click({ timeout: 60_000 });
      const requestsBeforeTurn = messageRequests().length;
      await send('[handoff] prepare compaction');
      const deadlineForTurn = Date.now() + 60_000;
      while (messageRequests().length === requestsBeforeTurn && Date.now() < deadlineForTurn) await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
      if (messageRequests().length === requestsBeforeTurn) throw new Error('Compaction provider turn did not reach the provider');
      await page.getByText('Handoff reply', { exact: false }).nth(1).waitFor({ timeout: 60_000 });
      const count = messageRequests().length;
      const compactions = async () => {
        const response = await page.request.get(new URL(`/api/session/${encodeURIComponent(sessionId)}/message?type=compaction&directory=${encodeURIComponent(fixture)}`, page.url()).toString());
        if (!response.ok()) throw new Error(`Compaction messages returned ${response.status()}`);
        const payload: unknown = await response.json();
        const data = Array.isArray(payload) ? payload : (payload as { data?: unknown }).data;
        if (!Array.isArray(data)) throw new Error(`Unexpected compaction messages: ${JSON.stringify(payload)}`);
        return data as Array<{ id: string; type: string; status: string; error?: unknown }>;
      };
      try {
        const previousIds = new Set((await compactions()).map((entry) => entry.id));
        const response = await page.request.post(new URL(`/api/session/${encodeURIComponent(sessionId)}/compact?directory=${encodeURIComponent(fixture)}`, page.url()).toString(), { data: {} });
        if (!response.ok()) throw new Error(`Compaction returned ${response.status()}: ${await response.text()}`);
        const deadline = Date.now() + 60_000;
        let completed = false;
        while (Date.now() < deadline) {
          const current = (await compactions()).find((entry) => entry.type === 'compaction' && !previousIds.has(entry.id));
          if (current?.status === 'failed') throw new Error(`Compaction failed: ${JSON.stringify(current.error)}`);
          if (current?.status === 'completed') { completed = true; break; }
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
        }
        if (!completed) throw new Error(`Compaction did not complete\n${await page.locator('main').innerText()}`);
        const added = messageRequests().slice(count);
        if (added.length !== 1) throw new Error(`Expected one compaction request, recorded ${added.length}`);
        added.forEach((entry) => assertHandoffRequest(entry.body));
      } finally {
        await saveHandoff();
      }
    });
    await check('provider card', async () => {
      if (!modelSelected) throw new Error('Antigravity model was not selected');
      await page.getByRole('button', { name: 'Settings', exact: true }).click({ timeout: 30_000 });
      await page.getByRole('button', { name: 'Providers', exact: true }).click({ timeout: 30_000 });
      const card = page.getByRole('button', { name: /Connected Google Antigravity/ }).first();
      try {
        try {
          await card.waitFor({ timeout: 60_000 });
          const text = (await card.textContent()) ?? '';
          if (!text.includes('Connected')) throw new Error(`Google Antigravity card does not read Connected: ${text}`);
          if (text.includes('Accounts:')) throw new Error(`Google Antigravity card shows a duplicate connection: ${text}`);
        } finally {
          await page.screenshot({ path: join(evidenceRoot, 'antigravity-providers.png'), fullPage: true });
        }
        await card.click({ timeout: 30_000 });
        await page.getByRole('heading', { name: 'Google Antigravity', exact: true }).waitFor({ timeout: 60_000 });
        await page.getByRole('button', { name: 'Actions for Google Antigravity' }).click({ timeout: 30_000 });
        await page.getByRole('menuitem', { name: 'Remove', exact: true }).click({ timeout: 30_000 });
        const confirm = page.getByRole('alertdialog');
        const confirmed = await confirm.waitFor({ timeout: 5_000 }).then(() => true, () => false);
        if (confirmed) await confirm.getByRole('button', { name: 'Remove', exact: true }).click({ timeout: 30_000 });
        await page.getByText('Not connected', { exact: true }).first().waitFor({ timeout: 60_000 });
        await page.getByRole('button', { name: 'Close settings' }).click({ timeout: 30_000 });
        await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 30_000 });
        await page.getByRole('button', { name: 'Settings', exact: true }).click({ timeout: 30_000 });
        await page.getByRole('button', { name: 'Providers', exact: true }).click({ timeout: 30_000 });
        try {
          const removed = page.getByRole('button', { name: /Not signed in Google Antigravity/ }).first();
          await removed.waitFor({ timeout: 60_000 });
          const removedText = (await removed.textContent()) ?? '';
          if (removedText.includes('Connected') || removedText.includes('Accounts:')) throw new Error(`Google Antigravity card still shows a connection after removal: ${removedText}`);
        } finally {
          await page.screenshot({ path: join(evidenceRoot, 'antigravity-providers-removed.png'), fullPage: true });
        }
      } finally {
        await closeSettings();
      }
    });
    await check('model picker after removal', async () => {
      if (!modelSelected) throw new Error('Antigravity model was not selected');
      try {
        await page.reload({ waitUntil: 'domcontentloaded' });
        // After the reload the transcript's model chips match too; the composer's picker is the last match.
        await page.locator('main').getByRole('button', { name: /Big Pickle|Antigravity|Gemini|Claude|Orchestrator/ }).last().click({ timeout: 60_000 });
        await page.getByRole('combobox', { name: 'Search models' }).fill('antigravity');
        const group = page.getByRole('group', { name: 'Google Antigravity' });
        await group.waitFor({ timeout: 60_000 });
        await group.getByRole('option').first().waitFor({ timeout: 60_000 });
      } finally {
        await page.keyboard.press('Escape').catch(() => {});
      }
    });
    await check('fake agent log', async () => {
      const entries = await records(root);
      await writeFile(join(evidenceRoot, 'antigravity-methods.txt'), `${entries.map((entry) => entry.method).join('\n')}\n`);
      const startups = entries.filter((entry) => entry.method === 'startup');
      if (!startups.length || startups.some((entry) => JSON.stringify(entry.params.argv) !== '["acp"]')) throw new Error('startup argv did not equal ["acp"]');
      const prompts = entries.filter((entry) => entry.method === 'session/prompt').map((entry) => entry.params.prompt);
      const expected = ['[tool] read it', '[permission:execute] run it', '[agy-read:../outside/info.txt] read outside', '[agy-run:cd ../outside && ls] list outside', "[agy-run:echo 'unterminated] check quoting", '[agy-run:rm -rf build] clean up', 'Leave the build folder alone.', '[return] continue this conversation', '[return] next unchanged turn'];
      const matches = prompts.length === expected.length && prompts.every((prompt, index) => {
        if (expected[index] === '[return] continue this conversation') return Array.isArray(prompt);
        if (!Array.isArray(prompt) || prompt.length !== 1) return false;
        const part: unknown = prompt[0];
        if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
        const fields = part as Record<string, unknown>;
        return Object.keys(fields).length === 2 && fields.type === 'text' && fields.text === expected[index];
      });
      if (!matches) throw new Error(`unexpected prompt payloads: ${JSON.stringify(prompts)}`);
    });
    await page.screenshot({ path: join(evidenceRoot, 'antigravity.png'), fullPage: true });
    return failures;
  },
  async afterCleanup({ root }) {
    const handoff = handoffServers.get(root);
    const port = handoff?.server.port;
    await handoff?.server.stop(true);
    handoffServers.delete(root);
    const failures: string[] = [];
    if (port) {
      await new Promise<void>((resolvePromise) => {
        const probe = createServer();
        probe.once('error', (error) => {
          failures.push(`handoff port ${port} remains occupied: ${error.message}`);
          resolvePromise();
        });
        probe.listen(port, '127.0.0.1', () => probe.close(() => resolvePromise()));
      });
    }
    let entries: LogRecord[];
    try { entries = await records(root); } catch { return failures; }
    // Only pids this run's own log recorded; pid 0 or negative would signal a process group.
    const pids = entries
      .filter((entry) => entry.method === 'startup' && Number.isInteger(entry.params.pid) && entry.params.pid! > 0)
      .map((entry) => entry.params.pid!);
    const surviving = pids.filter(isAlive);
    if (!surviving.length) return failures;
    failures.push(`fake agent processes remain: ${surviving.join(', ')}`);
    surviving.forEach((pid) => signal(pid, 'SIGTERM'));
    const stubborn = await waitForExit(surviving, 2_000);
    stubborn.forEach((pid) => signal(pid, 'SIGKILL'));
    const unkillable = await waitForExit(stubborn, 2_000);
    if (unkillable.length) failures.push(`fake agent processes could not be terminated: ${unkillable.join(', ')}`);
    return failures;
  },
};

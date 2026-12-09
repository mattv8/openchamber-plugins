import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { accessSync, constants, mkdirSync, statSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createGitFixture } from '../scripts/fixtures.js';
import type { HostScenario } from './types.js';

type LogRecord = { method: string; params: { pid?: number; argv?: unknown; prompt?: unknown } };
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
    };
  },
  async prepareFixture(root) {
    const fixture = await createGitFixture(root);
    await mkdir(join(dirname(fixture), 'outside'), { recursive: true });
    await writeFile(join(dirname(fixture), 'outside', 'info.txt'), 'outside fixture\n');
    await writeFile(join(fixture, 'opencode.json'), JSON.stringify({ permissions: [
      { action: 'shell', resource: '*', effect: 'ask' },
      { action: 'external_directory', resource: '*', effect: 'ask' },
    ] }));
    return fixture;
  },
  assertInstalled(guest) {
    if (guest.id !== 'antigravity' || guest.entry || guest.pageEntry || guest.statusEntry) throw new Error('Antigravity must not contribute panel, page, or status entries.');
    if (JSON.stringify(guest.capabilities?.requested) !== JSON.stringify(['opencodePlugin'])) throw new Error(`Unexpected Antigravity capabilities: ${JSON.stringify(guest.capabilities?.requested)}`);
  },
  async verify({ page, evidenceRoot, root, fixture }) {
    const failures: string[] = [];
    await mkdir(evidenceRoot, { recursive: true });
    const check = async (name: string, action: () => Promise<void>) => {
      try { await action(); } catch (error) { failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); }
    };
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
      const expected = ['[tool] read it', '[permission:execute] run it', '[agy-read:../outside/info.txt] read outside', '[agy-run:cd ../outside && ls] list outside', "[agy-run:echo 'unterminated] check quoting", '[agy-run:rm -rf build] clean up', 'Leave the build folder alone.'];
      const matches = prompts.length === expected.length && prompts.every((prompt, index) => {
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
    let entries: LogRecord[];
    try { entries = await records(root); } catch { return []; }
    // Only pids this run's own log recorded; pid 0 or negative would signal a process group.
    const pids = entries
      .filter((entry) => entry.method === 'startup' && Number.isInteger(entry.params.pid) && entry.params.pid! > 0)
      .map((entry) => entry.params.pid!);
    const surviving = pids.filter(isAlive);
    if (!surviving.length) return [];
    const failures = [`fake agent processes remain: ${surviving.join(', ')}`];
    surviving.forEach((pid) => signal(pid, 'SIGTERM'));
    const stubborn = await waitForExit(surviving, 2_000);
    stubborn.forEach((pid) => signal(pid, 'SIGKILL'));
    const unkillable = await waitForExit(stubborn, 2_000);
    if (unkillable.length) failures.push(`fake agent processes could not be terminated: ${unkillable.join(', ')}`);
    return failures;
  },
};

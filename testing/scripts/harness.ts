import { access, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { _electron, chromium, type ElectronApplication } from 'playwright';
import { GuestCatalogSchema, PortAddressSchema, SessionIdentitySchema, type InstalledGuest } from '../../plugins/git-graph/tests/integration/host-fixture-contracts.js';
import { removeFixture } from './fixtures.js';
import { electronExecutableCandidates, hasTrustedHostRemote, hostEntry, hostEnvironment, isCleanGitStatus, isolatedEnvironment, parseHostLock, requireEnvironment, uploadHeaders, type HostEntry, type HostLock, type HostTarget } from './contracts.js';
import { authenticatedHeaders, discoverRuntimeConnection, electronDevArguments, electronLaunchEnvironment, nativeEvidenceRoot, nativeProcessIds, reapNativeProcesses, requireElectronAssets } from './electron.js';

import { scenarioFor } from '../scenarios/index.js';
import type { PluginRelease } from '../../tooling/plugins.js';

const repositoryRoot = resolve(import.meta.dir, '../..');
const lockPath = join(repositoryRoot, 'testing/hosts.lock.json');

function run(command: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolvePromise(stdout.trim()) : reject(new Error(`${command} ${args.join(' ')} failed: ${stderr.trim()}`)));
  });
}

async function readLock(): Promise<HostLock> {
  return parseHostLock(JSON.parse(await readFile(lockPath, 'utf8')));
}

async function optionalRun(command: string, args: string[], cwd: string): Promise<string | null> {
  try {
    return await run(command, args, cwd);
  } catch {
    return null;
  }
}

async function assertHostIdentity(source: string, lock: HostEntry): Promise<void> {
  const head = await run('git', ['rev-parse', 'HEAD'], source);
  const remotes = {
    origin: await optionalRun('git', ['remote', 'get-url', 'origin'], source),
    upstream: await optionalRun('git', ['remote', 'get-url', 'upstream'], source),
  };
  if (!hasTrustedHostRemote(remotes, lock.repository)) throw new Error(`Host must use ${lock.repository} as origin or upstream; got origin=${remotes.origin ?? '<none>'}, upstream=${remotes.upstream ?? '<none>'}.`);
  if (head !== lock.revision) throw new Error(`Stock host must be ${lock.revision}; got ${head}.`);
  if (!isCleanGitStatus(await run('git', ['status', '--porcelain', '--untracked-files=all'], source))) throw new Error('Stock host must be clean; local changes are not isolation evidence.');
}

async function availablePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = PortAddressSchema.safeParse(server.address());
      server.close((error) => {
        if (error) reject(error);
        else if (!address.success) reject(new Error('Unable to allocate loopback port.'));
        else resolvePromise(address.data.port);
      });
    });
  });
}

async function waitForServer(url: string, child: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Host exited before becoming ready (${child.exitCode}).`);
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch {
      // The host owns startup; retry its documented loopback endpoint.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  throw new Error('Host did not become ready within 30 seconds.');
}

function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolvePromise) => {
    child.once('exit', () => resolvePromise());
    child.kill('SIGTERM');
    setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 2_000).unref();
  });
}

async function installPackedPlugin(url: string, archive: string, headers: Record<string, string> = {}): Promise<void> {
  if (!archive.endsWith('.zip')) throw new Error('OPENCHAMBER_PLUGIN_ZIP must point to a packed .zip, never a source tree.');
  await access(archive);
  const payload = await Bun.file(archive).arrayBuffer();
  const response = await fetch(`${url}/api/guests/upload`, { method: 'POST', headers: { ...uploadHeaders(payload.byteLength), ...headers }, body: payload });
  if (!response.ok) throw new Error(`Packed plugin install failed: ${response.status} ${await response.text()}`);
}

async function approveInstalledPlugin(url: string, guest: InstalledGuest, headers: Record<string, string> = {}): Promise<void> {
  const requested = guest.capabilities?.requested ?? [];
  const response = await fetch(`${url}/api/guests/${encodeURIComponent(guest.id)}/capabilities`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ granted: requested }),
  });
  if (!response.ok) throw new Error(`${guest.id} capability approval failed: ${response.status} ${await response.text()}`);
}

type SessionIdentity = { id: string; title: string };

async function createFixtureSession(url: string, fixture: string, title: string, headers: Record<string, string> = {}): Promise<SessionIdentity> {
  const response = await fetch(`${url}/api/session?directory=${encodeURIComponent(fixture)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ title, location: { directory: fixture } }),
  });
  if (!response.ok) throw new Error(`Fixture session creation failed: ${response.status} ${await response.text()}`);
  const payload = SessionIdentitySchema.safeParse(await response.json());
  if (!payload.success) {
    throw new Error('Fixture session creation returned no session id.');
  }
  return { id: payload.data.id, title };
}

function redactRuntimeSecrets(message: string): string {
  return message.replace(/(["']?authorization["']?\s*[:=]\s*["']?bearer\s+|["']?clientToken["']?\s*[:=]\s*["']?|--openchamber-client-token=)[^\s"']+/gi, '$1[redacted]');
}

async function registerFixtureProject(dataDirectory: string, fixture: string, pluginId: string, desktop = false): Promise<void> {
  await writeFile(join(dataDirectory, 'settings.json'), JSON.stringify({
    projects: [{ id: `${pluginId}-fixture`, path: fixture, addedAt: Date.now(), lastOpenedAt: Date.now() }],
    activeProjectId: `${pluginId}-fixture`,
    lastDirectory: fixture,
    ...(desktop ? { desktopDefaultHostId: 'local', desktopInitialHostChoiceCompleted: true } : {}),
  }, null, 2));
}

export async function runIsolatedHost(target: HostTarget, plugin: PluginRelease): Promise<void> {
  if (!plugin.hostTest) throw new Error(`No host test configured for plugin: ${plugin.id}`);
  const scenario = scenarioFor(plugin.id);
  if (target === 'electron' && !scenario.supportsElectron) throw new Error(`test:app:electron is UNAVAILABLE for plugin: ${plugin.id}`);
  const source = requireEnvironment('OPENCHAMBER_HOST_SOURCE');
  const archive = requireEnvironment('OPENCHAMBER_PLUGIN_ZIP');
  const opencode = requireEnvironment('OPENCHAMBER_TEST_OPENCODE_BINARY');
  const lock = await readLock();
  await assertHostIdentity(source, hostEntry(lock, plugin.hostTest));
  await mkdir(join(repositoryRoot, '.cache'), { recursive: true });
  if (target === 'electron') {
    const candidates = electronExecutableCandidates(source);
    let executable: string | null = null;
    for (const candidate of candidates) {
      try {
        await access(candidate);
        executable = candidate;
        break;
      } catch {
        // Try the next platform-specific candidate.
      }
    }
    if (!executable) {
      throw new Error(`test:app:electron is UNAVAILABLE: no unpackaged Electron binary exists in ${source}. Checked ${candidates.join(', ')}. Run the host's Electron install step before native-shell verification.`);
    }
    const { entry } = await requireElectronAssets(source);
    const runRoot = await Bun.$`mktemp -d ${join(repositoryRoot, `.cache/${plugin.id}-electron-XXXXXX`)}`.text();
    const root = runRoot.trim();
    let app: ElectronApplication | undefined;
    try {
      const environment = { ...electronLaunchEnvironment(root, opencode), ...scenario.environment?.({ root }) };
      const isolatedPaths = Object.values(hostEnvironment(root)).filter((path): path is string => path !== undefined);
      await Promise.all(isolatedPaths.map((path) => mkdir(path.endsWith('.json') ? resolve(path, '..') : path, { recursive: true })));
      const fixture = await scenario.prepareFixture(join(root, 'fixture'));
      await registerFixtureProject(environment.OPENCHAMBER_DATA_DIR!, fixture, plugin.id, true);
      app = await _electron.launch({
        executablePath: executable,
        args: await electronDevArguments(entry),
        cwd: resolve(source, 'packages/electron'),
        env: Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      });
      const electronProcess = app.process();
      const processOutput: string[] = [];
      const captureProcessOutput = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
        const line = `${stream}: ${redactRuntimeSecrets(chunk.toString())}`;
        processOutput.push(line);
        if (processOutput.length > 100) processOutput.shift();
      };
      electronProcess.stdout?.on('data', (chunk: Buffer) => captureProcessOutput('stdout', chunk));
      electronProcess.stderr?.on('data', (chunk: Buffer) => captureProcessOutput('stderr', chunk));
      const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData')).catch((error) => {
        const detail = redactRuntimeSecrets(processOutput.join('')).trim() || '<no child output captured>';
        throw new Error(`Electron exited during startup (exit=${electronProcess.exitCode}, signal=${electronProcess.signalCode}): ${error instanceof Error ? error.message : String(error)}\n${detail}`);
      });
      if (userData !== environment.OPENCHAMBER_DESKTOP_USER_DATA_DIR) throw new Error('Electron did not use the isolated userData directory.');
      const electronVersion = await app.evaluate(() => process.versions.electron);
      if (!electronVersion) throw new Error('Electron runtime version was unavailable.');
      if (await app.evaluate(({ app: electronApp }) => electronApp.isDefaultProtocolClient('openchamber'))) {
        throw new Error('Test Electron is registered as the default openchamber:// handler; restore the installed app before native verification.');
      }
      const bounds = await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        if (!window) return null;
        window.setBounds({ width: 1280, height: 720 });
        return window.getBounds();
      });
      if (!bounds || bounds.width < 1280 || bounds.height < 720) throw new Error('Electron window could not use the required native verification bounds.');
      const page = await app.firstWindow();
      const connection = await discoverRuntimeConnection(page);
      const headers = authenticatedHeaders(connection);
      await installPackedPlugin(connection.apiBaseUrl, archive, headers);
      const guests = GuestCatalogSchema.parse(await fetch(`${connection.apiBaseUrl}/api/guests`, { headers }).then(async (response) => response.ok ? response.json() : Promise.reject(new Error(`Guest catalog failed: ${response.status}`))));
      const installed = guests.guests.find((guest) => guest.id === plugin.id);
      if (!installed) throw new Error(`Packed ${plugin.displayName} plugin did not appear in the real host catalog.`);
      scenario.assertInstalled(installed);
      await approveInstalledPlugin(connection.apiBaseUrl, installed, headers);
      const fixtureSession = await createFixtureSession(connection.apiBaseUrl, fixture, scenario.sessionTitle, headers);
      await page.reload({ waitUntil: 'domcontentloaded' });
      if (fixtureSession) await page.getByText(fixtureSession.title, { exact: true }).first().click({ timeout: 30_000 });
      const failures = await scenario.verify({ page, evidenceRoot: nativeEvidenceRoot(repositoryRoot), fixture, root });
      if (failures.length > 0) throw new Error(`electron actual-app checks failed:\n- ${failures.join('\n- ')}`);
      console.log(`PASS electron: installed packed ${plugin.displayName} into an isolated real host with fixture ${basename(fixture)}.`);
    } finally {
      let observedPids: number[] = [];
      try {
        observedPids = await nativeProcessIds(root);
      } finally {
        try {
          await app?.close();
        } finally {
          // Verify the processes, not just the reaper's return value, before
          // removing the registry that identifies this run's detached children.
          await reapNativeProcesses(source, root, opencode, observedPids);
          await removeFixture(join(root, 'fixture'));
          await rm(root, { recursive: true, force: true });
        }
      }
    }
    return;
  }
  await stat(join(source, 'packages/web/server/index.js'));
  try {
    await stat(join(source, 'packages/web/dist/index.html'));
  } catch {
    throw new Error(`Host UI assets are absent at ${join(source, 'packages/web/dist/index.html')}. Run the host's documented build before starting an actual browser test.`);
  }
  const runRoot = await Bun.$`mktemp -d ${join(repositoryRoot, `.cache/${plugin.id}-host-XXXXXX`)}`.text();
  const root = runRoot.trim();
  const environment = { ...isolatedEnvironment(root, opencode), ...scenario.environment?.({ root }) };
  const port = await availablePort();
  const url = `http://127.0.0.1:${port}`;
  let host: ChildProcess | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let runError: unknown;
  let cleanupFailures: string[] = [];
  try {
    const isolatedPaths = Object.values(hostEnvironment(root)).filter((path): path is string => path !== undefined);
    await Promise.all(isolatedPaths.map((path) => mkdir(path.endsWith('.json') ? resolve(path, '..') : path, { recursive: true })));
    const fixture = await scenario.prepareFixture(join(root, 'fixture'));
    await registerFixtureProject(environment.OPENCHAMBER_DATA_DIR!, fixture, plugin.id);
    host = spawn(process.execPath, ['packages/web/server/index.js', '--host', '127.0.0.1', '--port', String(port)], { cwd: source, env: environment, stdio: 'pipe', detached: process.platform !== 'win32' });
    await waitForServer(url, host);
    await installPackedPlugin(url, archive);
    const guests = GuestCatalogSchema.parse(await fetch(`${url}/api/guests`).then(async (response) => response.ok ? response.json() : Promise.reject(new Error(`Guest catalog failed: ${response.status}`))));
    const installed = guests.guests.find((guest) => guest.id === plugin.id);
    if (!installed) throw new Error(`Packed ${plugin.displayName} plugin did not appear in the real host catalog.`);
    scenario.assertInstalled(installed);
    await approveInstalledPlugin(url, installed);
    const fixtureSession = await createFixtureSession(url, fixture, scenario.sessionTitle);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const consoleMessages: string[] = [];
    page.on('console', (message) => consoleMessages.push(redactRuntimeSecrets(`${message.type()}: ${message.text()}`)));
    const serviceEvidence = scenario.attachEvidence?.(page, fixture);
    await page.goto(scenario.sessionByUrl ? `${url}/?session=${encodeURIComponent(fixtureSession.id)}` : url, { waitUntil: 'domcontentloaded' });
    if (!scenario.sessionByUrl) await page.getByText(fixtureSession.title, { exact: true }).first().click({ timeout: 30_000 });
    const evidenceRoot = join(repositoryRoot, '.cache/evidence/web');
    const actualBehaviorFailures: string[] = [];
    actualBehaviorFailures.push(...await scenario.verify({ page, evidenceRoot, fixture, root }));
    await writeFile(join(evidenceRoot, `${target}-${plugin.id}-console.txt`), `${consoleMessages.join('\n')}\n`);
    if (serviceEvidence) await writeFile(join(evidenceRoot, `${target}-${plugin.id}-service.txt`), `${serviceEvidence.join('\n')}\n`);
    if (actualBehaviorFailures.length > 0) {
      throw new Error(`${target} actual-app checks failed:\n- ${actualBehaviorFailures.join('\n- ')}`);
    }
    console.log(`PASS ${target}: installed packed ${plugin.displayName} into an isolated real host with fixture ${basename(fixture)}.`);
  } catch (error) {
    runError = error;
  } finally {
    await browser?.close();
    await stop(host);
    try {
      cleanupFailures = await scenario.afterCleanup?.({ root }) ?? [];
    } finally {
      await removeFixture(join(root, 'fixture'));
      await rm(root, { recursive: true, force: true });
    }
  }
  if (cleanupFailures.length) throw new Error(`Post-cleanup checks failed:\n- ${cleanupFailures.join('\n- ')}${runError ? `\nOriginal error: ${String(runError)}` : ''}`);
  if (runError) throw runError;
}

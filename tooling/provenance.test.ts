import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pluginById } from './plugins.js';
import { writeProvenance } from './provenance.js';

const sourceSHA = 'a'.repeat(40);
const workflowURL = 'https://example.test/run';
const fixtureBytes = 'archive fixture';
const fixtureDigest = createHash('sha256').update(fixtureBytes).digest('hex');
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const makeRoot = async (id: string, version: string, revision?: string): Promise<string> => {
  const root = await mkdtemp(resolve(tmpdir(), 'provenance-'));
  roots.push(root);
  const artifact = resolve(root, 'artifacts', id);
  await mkdir(resolve(artifact, 'package'), { recursive: true });
  await writeFile(resolve(artifact, 'package/package.json'), JSON.stringify({ version }));
  await writeFile(resolve(artifact, `${id}.zip`), fixtureBytes);
  if (revision !== undefined) {
    await mkdir(resolve(root, 'testing'), { recursive: true });
    await writeFile(resolve(root, 'testing/hosts.lock.json'), JSON.stringify({ stock: { repository: 'openchamber/openchamber', version: '2.1.1', revision } }));
  }
  return root;
};

const readJSON = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));

test('writes provenance with host SHA for a plugin with a host test', async () => {
  const hostRevision = 'b'.repeat(40);
  const root = await makeRoot('git-graph', '0.4.2', hostRevision);
  const githubOutput = resolve(root, 'github-output');
  await writeFile(githubOutput, '');

  const digest = await writeProvenance({ plugin: pluginById('git-graph'), root, sourceSHA, workflowURL, githubOutput });

  const artifact = resolve(root, 'artifacts/git-graph');
  expect(digest).toBe(fixtureDigest);
  expect(await readJSON(resolve(artifact, 'provenance.json'))).toEqual({
    sourceSHA,
    pluginVersion: '0.4.2',
    workflowURL,
    archive: { name: 'git-graph.zip', sha256: fixtureDigest },
    hostSHA: hostRevision,
  });
  expect(await readFile(resolve(artifact, 'git-graph.zip.sha256'), 'utf8')).toBe(`${fixtureDigest}  git-graph.zip\n`);
  expect(await readFile(githubOutput, 'utf8')).toBe(`plugin_sha256=${fixtureDigest}\nhost_test=stock\nhost_revision=${hostRevision}\n`);
});

test('omits host SHA for a plugin without a host test', async () => {
  const root = await makeRoot('antigravity', '1.0.0');
  const githubOutput = resolve(root, 'github-output');

  const { hostTest, ...plugin } = pluginById('antigravity');
  expect(hostTest).toBe('stock-current');
  await writeProvenance({ plugin, root, sourceSHA, workflowURL, githubOutput });
  expect(await readFile(githubOutput, 'utf8')).toBe(`plugin_sha256=${fixtureDigest}\nhost_test=\nhost_revision=\n`);

  const provenance = await readJSON(resolve(root, 'artifacts/antigravity/provenance.json'));
  expect(provenance).toEqual({
    sourceSHA,
    pluginVersion: '1.0.0',
    workflowURL,
    archive: { name: 'antigravity.zip', sha256: fixtureDigest },
  });
  expect(provenance).not.toHaveProperty('hostSHA');
});

test('uses the named host entry and rejects an unknown entry', async () => {
  const root = await makeRoot('git-graph', '0.4.2', 'b'.repeat(40));
  const currentRevision = 'c'.repeat(40);
  await writeFile(resolve(root, 'testing/hosts.lock.json'), JSON.stringify({
    stock: { repository: 'openchamber/openchamber', version: '2.1.1', revision: 'b'.repeat(40) },
    current: { repository: 'openchamber/openchamber', version: '2.8.2', revision: currentRevision },
  }));
  const plugin = { ...pluginById('git-graph'), hostTest: 'current' };
  const githubOutput = resolve(root, 'github-output');
  await writeProvenance({ plugin, root, sourceSHA, workflowURL, githubOutput });
  expect(await readJSON(resolve(root, 'artifacts/git-graph/provenance.json'))).toHaveProperty('hostSHA', currentRevision);
  expect(await readFile(githubOutput, 'utf8')).toContain(`host_test=current\nhost_revision=${currentRevision}\n`);
  await expect(writeProvenance({ plugin: { ...plugin, hostTest: 'missing' }, root, sourceSHA, workflowURL })).rejects.toThrow('missing');
});

test('rejects an invalid source SHA and an empty workflow URL', async () => {
  const root = await makeRoot('antigravity', '1.0.0');
  const plugin = pluginById('antigravity');

  await expect(writeProvenance({ plugin, root, sourceSHA: 'ABC', workflowURL })).rejects.toThrow('Invalid source SHA');
  await expect(writeProvenance({ plugin, root, sourceSHA, workflowURL: '' })).rejects.toThrow('Workflow URL is required');
});

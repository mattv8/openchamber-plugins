import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { archiveName, artifactDirectory, assertPluginId, distributionBranch, distributionMarker, pluginById, plugins, releaseAssets, releaseMarker, tagPrefix } from './plugins.js';
import { hostEntry, parseHostLock } from '../testing/scripts/contracts.js';

test('each host test names a locked host', async () => {
  const lock = parseHostLock(await Bun.file(resolve(import.meta.dir, '../testing/hosts.lock.json')).json());
  for (const plugin of plugins) if (plugin.hostTest) expect(() => hostEntry(lock, plugin.hostTest!)).not.toThrow();
  expect(pluginById('antigravity').hostTest).toBe('stock-current');
});

test('registry has unique ids, one latest plugin, and matching package names', async () => {
  expect(new Set(plugins.map((plugin) => plugin.id)).size).toBe(plugins.length);
  expect(plugins.filter((plugin) => plugin.latest)).toHaveLength(1);
  for (const plugin of plugins) {
    const manifest = await Bun.file(resolve(import.meta.dir, '..', plugin.sourceDirectory, 'package.json')).json();
    expect(manifest.name).toBe(plugin.packageName);
  }
});

test('registry derives release names and rejects unknown ids', () => {
  const plugin = pluginById('git-graph');
  expect(tagPrefix(plugin)).toBe('git-graph/v');
  expect(distributionBranch(plugin)).toBe('git-graph');
  expect(artifactDirectory(plugin)).toBe('artifacts/git-graph');
  expect(archiveName(plugin)).toBe('git-graph.zip');
  expect(releaseAssets(plugin)).toEqual(['git-graph.zip', 'git-graph.zip.sha256', 'provenance.json']);
  expect(releaseMarker(plugin)).toBe('<!-- openchamber-automated-git-graph -->');
  expect(distributionMarker(plugin)).toBe('<!-- openchamber-git-graph-distribution -->');
  expect(() => pluginById('nope')).toThrow('Unknown plugin: nope');
});

test('validates plugin ids before lookup', () => {
  for (const id of ['a', 'git-graph', 'a1-b2', 'a'.repeat(40)]) expect(() => assertPluginId(id)).not.toThrow();
  for (const id of ['git-graph/preview', 'Git-Graph', '-x', 'x-', 'a--b', '', 'a'.repeat(41), 'main', 'master', 'head']) {
    expect(() => assertPluginId(id)).toThrow('Invalid plugin id');
    expect(() => pluginById(id)).toThrow('Invalid plugin id');
  }
});

test('smoke checks the plugin export', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'plugin-smoke-'));
  try {
    const directory = resolve(root, 'dist/plugin');
    await mkdir(directory, { recursive: true });
    await writeFile(resolve(directory, 'package.json'), '{"type":"module"}');
    const entry = resolve(directory, 'index.js');
    const smoke = pluginById('antigravity').smoke!;
    await writeFile(entry, "export default { id: 'test' };");
    await expect(smoke(root)).rejects.toThrow();
    await writeFile(entry, "export default { id: 'test', setup() {} };");
    await expect(smoke(root)).resolves.toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

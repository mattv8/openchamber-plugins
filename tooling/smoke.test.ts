import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pluginById, type PluginRelease } from './plugins.js';
import { smokeArchive } from './smoke.js';

const makeZip = async (): Promise<{ root: string; archive: string }> => {
  const root = await mkdtemp(resolve(tmpdir(), 'smoke-src-'));
  const content = resolve(root, 'content');
  await mkdir(content, { recursive: true });
  await writeFile(resolve(content, 'marker.txt'), 'ok');
  const archive = resolve(root, 'plugin.zip');
  const result = Bun.spawnSync(['zip', '-qr', archive, '.'], { cwd: content });
  if (result.exitCode !== 0) throw new Error('zip fixture failed');
  return { root, archive };
};

const stubPlugin = (overrides: Partial<Pick<PluginRelease, 'validateTree' | 'smoke'>>): PluginRelease => ({
  ...pluginById('git-graph'),
  validateTree: async () => {},
  ...overrides,
});

test('runs validateTree and smoke on the extracted archive', async () => {
  const { root, archive } = await makeZip();
  try {
    const seen: string[] = [];
    const record = async (folder: string): Promise<void> => {
      expect(await Bun.file(resolve(folder, 'marker.txt')).text()).toBe('ok');
      seen.push(folder);
    };
    await smokeArchive(stubPlugin({ validateTree: record, smoke: record }), archive);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('throws when the ZIP is missing', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'smoke-missing-'));
  try {
    await expect(smokeArchive(stubPlugin({}), resolve(root, 'missing.zip'))).rejects.toThrow('Cannot read release ZIP');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('propagates smoke failures and removes the temp folder', async () => {
  const { root, archive } = await makeZip();
  try {
    let folder = '';
    const failing = async (path: string): Promise<void> => {
      folder = path;
      throw new Error('smoke failed');
    };
    await expect(smokeArchive(stubPlugin({ smoke: failing }), archive)).rejects.toThrow('smoke failed');
    expect(folder).not.toBe('');
    expect(existsSync(folder)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

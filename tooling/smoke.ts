import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { archiveName, artifactDirectory, pluginById, type PluginRelease } from './plugins.js';

const extractArchive = (archive: string, destination: string): void => {
  const result = Bun.spawnSync(['unzip', '-qq', archive, '-d', destination]);
  if (result.exitCode !== 0) throw new Error('Cannot read release ZIP');
};

export const smokeArchive = async (plugin: PluginRelease, archive: string): Promise<void> => {
  const temp = await mkdtemp(resolve(tmpdir(), `${plugin.id}-smoke-`));
  try {
    extractArchive(archive, temp);
    await plugin.validateTree(temp);
    await plugin.smoke?.(temp);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  const plugin = pluginById(process.argv.at(2) ?? '');
  const root = resolve(import.meta.dir, '..');
  await smokeArchive(plugin, resolve(root, artifactDirectory(plugin), archiveName(plugin)));
  console.log(`Smoke test passed for ${plugin.displayName}.`);
}

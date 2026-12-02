import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildGitGraph, packageGitGraph, releaseManifest, validateGitGraph, validateReleaseTree } from './plugins/git-graph.js';
import { antigravityManifest, buildAntigravity, packageAntigravity, validateAntigravity, validateAntigravityTree } from './plugins/antigravity.js';

export interface PluginRelease {
  readonly id: string;
  readonly displayName: string;
  readonly packageName: string;
  readonly sourceDirectory: string;
  readonly releasePaths: readonly string[];
  readonly hostTest?: string;
  readonly latest: boolean;
  build(): Promise<void>;
  package(): Promise<string>;
  manifest(): unknown;
  validate(): Promise<void>;
  validateTree(root: string): Promise<void>;
  smoke?(root: string): Promise<void>;
}

export const assertPluginId = (id: string): void => {
  if (id.length > 40 || !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id) || ['main', 'master', 'head'].includes(id)) {
    throw new Error(`Invalid plugin id: ${id}`);
  }
};

export const plugins: readonly PluginRelease[] = [
  {
    id: 'git-graph', displayName: 'Git Graph', packageName: '@openchamber-plugin/git-graph',
    sourceDirectory: 'plugins/git-graph', releasePaths: ['testing/'], hostTest: 'stock', latest: true,
    build: buildGitGraph, package: packageGitGraph, manifest: releaseManifest,
    validate: validateGitGraph, validateTree: validateReleaseTree,
  },
  {
    id: 'antigravity', displayName: 'Google Antigravity', packageName: '@openchamber-plugin/antigravity',
    sourceDirectory: 'plugins/antigravity', releasePaths: [], hostTest: 'stock-current', latest: false,
    build: buildAntigravity, package: packageAntigravity, manifest: antigravityManifest,
    validate: validateAntigravity, validateTree: validateAntigravityTree,
    async smoke(root: string): Promise<void> {
      const url = pathToFileURL(resolve(root, 'dist/plugin/index.js')).href;
      const code = `const plugin = (await import(${JSON.stringify(url)})).default; if (typeof plugin?.id !== 'string' || typeof plugin?.setup !== 'function') { console.error('Invalid plugin export'); process.exit(1); }`;
      const result = Bun.spawnSync(['node', '--input-type=module', '-e', code]);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    },
  },
];

for (const plugin of plugins) assertPluginId(plugin.id);

export const pluginById = (id: string): PluginRelease => {
  assertPluginId(id);
  const plugin = plugins.find((entry) => entry.id === id);
  if (!plugin) throw new Error(`Unknown plugin: ${id}`);
  return plugin;
};
export const tagPrefix = (plugin: PluginRelease): string => `${plugin.id}/v`;
export const distributionBranch = (plugin: PluginRelease): string => plugin.id;
export const artifactDirectory = (plugin: PluginRelease): string => `artifacts/${plugin.id}`;
export const archiveName = (plugin: PluginRelease): string => `${plugin.id}.zip`;
export const releaseAssets = (plugin: PluginRelease): readonly string[] => [archiveName(plugin), `${archiveName(plugin)}.sha256`, 'provenance.json'];
export const releaseMarker = (plugin: PluginRelease): string => `<!-- openchamber-automated-${plugin.id} -->`;
export const distributionMarker = (plugin: PluginRelease): string => `<!-- openchamber-${plugin.id}-distribution -->`;

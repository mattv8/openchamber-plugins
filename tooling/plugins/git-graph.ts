import { parseManifestJson } from '@openchamber/sdk/schemas';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveReleaseVersion } from '../version.js';
import { writeChecksum } from '../archive.js';
import { GitGraphRequestSchema, GitGraphResponseSchema } from '../../plugins/git-graph/src/shared/protocol.js';

const root = resolve(import.meta.dir, '../..');
const plugin = resolve(root, 'plugins/git-graph');
const dist = resolve(plugin, 'dist');

export const sourcePackageVersion = (): string => JSON.parse(readFileSync(resolve(plugin, 'package.json'), 'utf8')).version;

export const releaseVersion = (): string => resolveReleaseVersion(sourcePackageVersion());

export const releaseManifest = () => ({
  name: '@openchamber-plugin/git-graph',
  version: releaseVersion(),
  type: 'module',
  main: './dist/service/index.js',
  openchamber: {
    apiVersion: 1 as const,
    engines: { openchamber: '>=2.1.1' },
    contributes: {
      panel: { id: 'git-graph', name: 'Git Graph', icon: 'git-branch' },
      statusSection: { entry: 'dist/panel/status.html', title: 'Git', height: 260, defaultExpanded: false, requiresProject: true },
      service: { entry: 'dist/service/index.js', runtime: 'host' as const, permissions: { exec: ['git', 'gh'] } },
      origins: ['https://avatars.githubusercontent.com'],
    },
  },
});

type ReleaseManifest = ReturnType<typeof releaseManifest>;

export const assertManifest = (manifest: ReleaseManifest): void => {
  const parsed = parseManifestJson(JSON.stringify(manifest));
  if (!parsed.ok) throw new Error(`Invalid OpenChamber manifest: ${parsed.code}: ${parsed.message}`);
};

export const assertAssetBudget = (assets: readonly { path: string; bytes: number }[]): void => {
  if (assets.length > 500) throw new Error('Release exceeds the 500-file asset limit');
  const bytes = assets.reduce((total, asset) => total + asset.bytes, 0);
  if (bytes > 40 * 1024 * 1024) throw new Error('Release exceeds the 40 MiB fetched asset limit');
};

export const assertNoUnresolvedPanelImports = (source: string): void => {
  if (/(?:^|[;])\s*import\s+(?:[\w*{])/.test(source) || /from\s+['"](?:react|react-dom)['"]/.test(source)) {
    throw new Error('Panel bundle contains unresolved chunks or external React imports');
  }
};

const listAssets = async (directory: string): Promise<{ path: string; bytes: number }[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const assets = await Promise.all(entries.map(async (entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return listAssets(path);
    return [{ path, bytes: (await stat(path)).size }];
  }));
  return assets.flat();
};

export const validateReleaseTree = async (releaseRoot: string): Promise<void> => {
  const packagePath = resolve(releaseRoot, 'package.json');
  if (!existsSync(packagePath)) throw new Error(`Missing release asset: ${packagePath}`);
  const manifest = await Bun.file(packagePath).json();
  assertManifest(manifest);
  const packedManifestPath = resolve(releaseRoot, 'dist/manifests/package.json');
  if (!existsSync(packedManifestPath)) throw new Error(`Missing release asset: ${packedManifestPath}`);
  const packedManifest = await Bun.file(packedManifestPath).json();
  if (packedManifest.version !== manifest.version) throw new Error('Release root and dist manifests have different versions');
  const contributions = manifest.openchamber.contributes;
  const entries = [contributions.statusSection === true ? contributions.statusSection.entry : contributions.statusSection?.entry, contributions.service.entry].filter(Boolean);
  for (const entry of new Set(entries)) {
    if (!entry || !existsSync(resolve(releaseRoot, entry))) throw new Error(`Missing release asset: ${entry}`);
  }
  const statusJs = resolve(releaseRoot, 'dist/panel/main.js');
  const stylesheet = resolve(releaseRoot, 'dist/panel/main.css');
  if (!existsSync(statusJs) || !existsSync(stylesheet)) throw new Error(`Missing release asset: ${statusJs}`);
  const source = await Bun.file(statusJs).text();
  assertNoUnresolvedPanelImports(source);
  assertAssetBudget(await listAssets(releaseRoot));
};

export async function buildGitGraph(): Promise<void> {
  await rm(dist, { recursive: true, force: true });
  await mkdir(resolve(dist, 'panel'), { recursive: true });
  await mkdir(resolve(dist, 'service'), { recursive: true });
  const [panel, service] = await Promise.all([
    Bun.build({ entrypoints: [resolve(plugin, 'src/panel/main.tsx')], outdir: resolve(dist, 'panel'), naming: '[name].[ext]', format: 'iife', target: 'browser', minify: true, splitting: false }),
    Bun.build({ entrypoints: [resolve(plugin, 'src/service/main.ts')], outdir: resolve(dist, 'service'), naming: 'index.js', format: 'esm', target: 'node', minify: true, splitting: false }),
  ]);
  if (!panel.success || !service.success) throw new Error('Git Graph bundling failed.');
  await Promise.all([
    cp(resolve(plugin, 'panel/status.html'), resolve(dist, 'panel/status.html')),
  ]);
  const manifest = releaseManifest();
  assertManifest(manifest);
  await mkdir(resolve(dist, 'manifests'), { recursive: true });
  await Bun.write(resolve(dist, 'manifests/package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Built ${dist}`);
}

export async function packageGitGraph(): Promise<string> {
  if (!existsSync(resolve(dist, 'panel/main.js')) || !existsSync(resolve(dist, 'service/index.js'))) throw new Error('Package is blocked: run bun run build -- git-graph first.');
  await rm(resolve(root, 'artifacts/git-graph'), { recursive: true, force: true });
  const releaseRoot = resolve(root, 'artifacts/git-graph/package');
  await rm(releaseRoot, { recursive: true, force: true });
  await mkdir(releaseRoot, { recursive: true });
  for (const file of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) await cp(resolve(plugin, file), resolve(releaseRoot, file));
  await cp(dist, resolve(releaseRoot, 'dist'), { recursive: true });
  await Bun.write(resolve(releaseRoot, 'package.json'), `${JSON.stringify(releaseManifest(), null, 2)}\n`);
  await validateReleaseTree(releaseRoot);
  const zip = resolve(root, 'artifacts/git-graph/git-graph.zip');
  await rm(zip, { force: true });
  const result = Bun.spawnSync(['zip', '-qr', zip, '.'], { cwd: releaseRoot });
  if (result.exitCode !== 0) throw new Error('zip failed for Git Graph');
  await writeChecksum(zip);
  console.log(`Prepared ${zip}`);
  return zip;
}

export async function validateGitGraph(): Promise<void> {
  for (const required of ['package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    if (!existsSync(resolve(plugin, required))) throw new Error(`Missing required release file: ${required}`);
  }
  assertManifest(releaseManifest());
  GitGraphRequestSchema.parse({ version: 1, requestId: 'validation', repositoryId: 'repository', snapshot: 'snapshot', operation: 'refresh' });
  GitGraphResponseSchema.parse({ version: 1, requestId: 'validation', operation: 'refresh', ok: true, data: { snapshot: 'snapshot', changed: false } });
  const packageRoot = resolve(root, 'artifacts/git-graph/package');
  if (existsSync(packageRoot)) await validateReleaseTree(packageRoot);
  console.log('Git Graph manifest, protocol schemas, and release assets are valid.');
}

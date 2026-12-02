import { cp, mkdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { releaseManifest, validateReleaseTree } from './release.js';
import { antigravityManifest, validateAntigravityTree } from './antigravity.js';

const root = resolve(import.meta.dir, '..');
const plugin = resolve(root, 'plugins/git-graph');
const dist = resolve(plugin, 'dist');

const packagePlugin = async (): Promise<string> => {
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
  return zip;
};

const target = process.argv.at(2);
if (target === 'antigravity') {
  const source = resolve(root, 'plugins/antigravity');
  const output = resolve(root, 'artifacts/antigravity');
  const packageRoot = resolve(output, 'package');
  if (!existsSync(resolve(source, 'dist/plugin/index.js'))) throw new Error('Package is blocked: run bun run build -- antigravity first.');
  await rm(output, { recursive: true, force: true });
  await mkdir(packageRoot, { recursive: true });
  for (const file of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'dist', 'assets']) {
    await cp(resolve(source, file), resolve(packageRoot, file), { recursive: true });
  }
  await Bun.write(resolve(packageRoot, 'package.json'), `${JSON.stringify(antigravityManifest(), null, 2)}\n`);
  await validateAntigravityTree(packageRoot);
  const archive = resolve(output, 'antigravity.zip');
  const result = Bun.spawnSync(['zip', '-qr', archive, '.'], { cwd: packageRoot });
  if (result.exitCode !== 0) throw new Error('zip failed for Antigravity');
  const checksum = createHash('sha256').update(Buffer.from(await Bun.file(archive).arrayBuffer())).digest('hex');
  await Bun.write(resolve(output, 'SHA256SUMS'), `${checksum}  antigravity.zip\n`);
  console.log(`Prepared ${archive}`);
  process.exit(0);
}
if (target !== 'git-graph') throw new Error('Usage: bun run package -- git-graph | antigravity');
if (!existsSync(resolve(dist, 'panel/main.js')) || !existsSync(resolve(dist, 'service/index.js'))) throw new Error('Package is blocked: run bun run build -- git-graph first.');
await rm(resolve(root, 'artifacts/git-graph'), { recursive: true, force: true });
const archive = await packagePlugin();
const checksum = `${createHash('sha256').update(Buffer.from(await Bun.file(archive).arrayBuffer())).digest('hex')}  ${archive.split('/').at(-1)}`;
await Bun.write(resolve(root, 'artifacts/git-graph/SHA256SUMS'), `${checksum}\n`);
console.log(`Prepared ${archive}`);

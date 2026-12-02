import { expect, test } from 'bun:test';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { comparablePath, packagedFiles, publishedFiles, publishedVersion, samePackage } from './package-diff.js';
import { pluginById } from './plugins.js';

test('compares package contents with published git blobs', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'package-diff-'));
  const packageRoot = await mkdtemp(resolve(tmpdir(), 'package-files-'));
  const git = (args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  try {
    git(['init']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.test']);
    await mkdir(resolve(root, 'nested'));
    await writeFile(resolve(root, 'package.json'), '{"version":"0.1.0"}');
    await writeFile(resolve(root, 'empty'), '');
    await writeFile(resolve(root, 'nested/file'), 'content');
    await writeFile(resolve(root, 'README.md'), 'readme');
    const graph = pluginById('git-graph');
    expect(publishedFiles(graph, git)).toBeUndefined();
    expect(publishedVersion(graph, git)).toBeUndefined();
    git(['add', '.']);
    git(['commit', '-m', 'package']);
    git(['update-ref', 'refs/remotes/origin/git-graph', 'HEAD']);
    for (const path of ['package.json', 'empty', 'nested', 'README.md']) await cp(resolve(root, path), resolve(packageRoot, path), { recursive: true });
    const files = await packagedFiles(packageRoot);
    for (const path of ['package.json', 'empty', 'nested/file']) expect(files.get(path)).toBe(git(['hash-object', path]).trim());
    expect(publishedVersion(graph, git)).toBe('0.1.0');
    const published = publishedFiles(graph, git)!;
    expect(samePackage(files, published)).toBe(true);
    await writeFile(resolve(packageRoot, 'README.md'), 'changed');
    expect(samePackage(await packagedFiles(packageRoot), published)).toBe(true);
    await writeFile(resolve(packageRoot, 'empty'), 'changed');
    expect(samePackage(await packagedFiles(packageRoot), published)).toBe(false);
    await writeFile(resolve(packageRoot, 'empty'), '');
    await writeFile(resolve(packageRoot, 'added'), 'added');
    expect(samePackage(await packagedFiles(packageRoot), published)).toBe(false);
    await rm(resolve(packageRoot, 'added'));
    await rm(resolve(packageRoot, 'empty'));
    expect(samePackage(await packagedFiles(packageRoot), published)).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); await rm(packageRoot, { recursive: true, force: true }); }
});

test('filters Markdown except notices', () => {
  expect(comparablePath('README.md')).toBe(false);
  expect(comparablePath('nested/notes.MD')).toBe(false);
  expect(comparablePath('THIRD_PARTY_NOTICES.md')).toBe(true);
  expect(comparablePath('dist/index.js')).toBe(true);
});

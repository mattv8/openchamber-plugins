import { expect, test } from 'bun:test';
import { cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { planRelease, refinePlan } from './release-planner.js';
import { pluginById } from './plugins.js';

const graph = pluginById('git-graph');
const anti = pluginById('antigravity');

test('refines a real release against the distribution branch', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'release-compare-'));
  const packageRoot = await mkdtemp(resolve(tmpdir(), 'release-package-'));
  const git = (args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  };
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Release fixture']);
    git(['config', 'user.email', 'release@example.test']);
    await writeFile(resolve(root, 'package.json'), '{"version":"0.1.0"}');
    await writeFile(resolve(root, 'index.js'), 'published');
    git(['add', '.']);
    git(['commit', '-m', 'release']);
    git(['tag', 'git-graph/v0.1.0']);
    git(['update-ref', 'refs/remotes/origin/git-graph', 'HEAD']);
    await cp(resolve(root, 'package.json'), resolve(packageRoot, 'package.json'));
    await cp(resolve(root, 'index.js'), resolve(packageRoot, 'index.js'));
    await mkdir(resolve(root, 'tooling'));
    await writeFile(resolve(root, 'tooling/change.ts'), 'changed');
    git(['add', '.']);
    git(['commit', '-m', 'tooling change']);
    const plan = planRelease(graph, git(['rev-parse', 'HEAD']).trim(), git, '0.1.0');
    const dependencies = { git, buildPackage: async () => packageRoot };
    expect(await refinePlan(graph, plan, dependencies)).toMatchObject({ shouldRelease: false, reason: 'package unchanged since git-graph/v0.1.0' });
    await writeFile(resolve(packageRoot, 'index.js'), 'changed');
    expect(await refinePlan(graph, plan, dependencies)).toMatchObject({ shouldRelease: true, reason: 'release-relevant changes' });
  } finally { await rm(root, { recursive: true, force: true }); await rm(packageRoot, { recursive: true, force: true }); }
});

test('release planning follows real git history, tags, and renamed build inputs', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'release-history-'));
  const git = (args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
  };
  const commit = (message: string) => { git(['add', '.']); git(['commit', '-m', message]); return git(['rev-parse', 'HEAD']); };
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Release fixture']);
    git(['config', 'user.email', 'release@example.test']);
    await mkdir(resolve(root, 'plugins/git-graph/src'), { recursive: true });
    await writeFile(resolve(root, 'plugins/git-graph/src/entry.ts'), 'export const version = 1;\n');
    const first = commit('Initial plugin');
    expect(planRelease(graph, first, git, '0.1.0').version).toBe('0.1.0');
    git(['tag', 'git-graph/v0.1.0']);
    git(['tag', 'antigravity/v0.7.0']);
    await writeFile(resolve(root, 'README.md'), 'Usage notes\n');
    const docs = commit('Document usage');
    expect(planRelease(graph, docs, git, '0.1.0').shouldRelease).toBe(false);
    await writeFile(resolve(root, 'plugins/git-graph/src/entry.ts'), 'export const version = 2;\n');
    const second = commit('Update plugin');
    expect(planRelease(graph, second, git, '0.1.0').version).toBe('0.1.1');
    expect(planRelease(anti, second, git, '0.1.0').shouldRelease).toBe(false);
    // An unsuccessful draft has no tag, so rerunning reserves the same version.
    expect(planRelease(graph, second, git, '0.1.0').version).toBe('0.1.1');
    git(['tag', 'git-graph/v0.1.1']);
    await mkdir(resolve(root, 'docs'), { recursive: true });
    await writeFile(resolve(root, 'docs/history.md'), 'Original history\n');
    const historicalRoot = commit('Add historical documentation');
    git(['tag', 'git-graph/v0.1.2']);
    await writeFile(resolve(root, 'docs/history.md'), 'Rewritten history\n');
    git(['add', 'docs/history.md']);
    const rewrittenRoot = git(['write-tree']);
    const rewrittenHistory = git(['commit-tree', rewrittenRoot, '-m', 'Rewrite historical documentation']);
    git(['reset', '--hard', historicalRoot]);
    const replayedRelease = git(['commit-tree', `${historicalRoot}^{tree}`, '-p', rewrittenHistory, '-m', 'Replay released tree']);
    git(['branch', 'rewritten', replayedRelease]);
    git(['checkout', 'rewritten']);
    expect(planRelease(graph, replayedRelease, git, '0.1.0').shouldRelease).toBe(false);
    await writeFile(resolve(root, 'plugins/git-graph/src/entry.ts'), 'export const version = 3;\n');
    const rebasedCode = commit('Update rebased plugin');
    expect(planRelease(graph, rebasedCode, git, '0.1.0').version).toBe('0.1.3');
    git(['checkout', 'main']);
    git(['tag', '-d', 'git-graph/v0.1.2']);
    expect(planRelease(graph, first, git, '0.1.0').shouldRelease).toBe(false);
    expect(planRelease(graph, second, git, '0.1.0').version).toBe('0.1.1');
    git(['mv', 'plugins/git-graph/src/entry.ts', 'docs/retired.md']);
    const renamed = commit('Retire source into documentation');
    expect(planRelease(graph, renamed, git, '0.1.0').version).toBe('0.1.2');
    expect(planRelease(graph, renamed, git, '0.2.0').version).toBe('0.2.0');
    git(['checkout', '-b', 'diverged', first]);
    await writeFile(resolve(root, 'independent.txt'), 'Other branch\n');
    commit('Independent release');
    git(['tag', 'git-graph/v0.9.0']);
    git(['checkout', 'main']);
    expect(planRelease(graph, renamed, git, '0.1.0').shouldRelease).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

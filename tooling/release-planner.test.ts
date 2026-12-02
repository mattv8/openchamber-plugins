import { describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { allPluginsOutput, matrixOutput, nextPatch, planRelease, refinePlan, refinePluginPlan, relevantPath, type ReleasePlan } from './release-planner.js';
import { packagedFiles } from './package-diff.js';
import { pluginById, plugins } from './plugins.js';
const graph = pluginById('git-graph');
const anti = pluginById('antigravity');
test('refines only ordinary patch releases against the published package', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'refine-plan-'));
  try {
    await writeFile(resolve(root, 'file'), 'content');
    const hash = (await packagedFiles(root)).get('file')!;
    let builds = 0;
    let missing = false;
    let version = '0.1.0';
    let publishedHash = hash;
    const fake = (args: string[]): string => {
      if (args[0] === 'rev-parse') { if (missing) throw new Error('missing'); return 'commit'; }
      if (args[0] === 'show') return JSON.stringify({ version });
      if (args[0] === 'ls-tree') return `100644 blob ${publishedHash}\tfile\0`;
      throw new Error(args.join(' '));
    };
    const dependencies = { git: fake, buildPackage: async () => { builds++; return root; } };
    const plan: ReleasePlan = { shouldRelease: true, version: '0.1.1', previousTag: 'git-graph/v0.1.0', reason: 'release-relevant changes' };
    expect(await refinePlan(graph, plan, dependencies)).toMatchObject({ shouldRelease: false, reason: 'package unchanged since git-graph/v0.1.0' });
    publishedHash = 'different';
    expect(await refinePlan(graph, plan, dependencies)).toMatchObject({ shouldRelease: true, reason: 'release-relevant changes' });
    missing = true;
    expect(await refinePlan(graph, plan, dependencies)).toMatchObject({ shouldRelease: true, reason: 'release-relevant changes (no published package to compare)' });
    missing = false;
    version = '0.0.9';
    expect(await refinePlan(graph, plan, dependencies)).toMatchObject({ shouldRelease: true, reason: 'release-relevant changes (no published package to compare)' });
    const count = builds;
    for (const unchanged of [
      { shouldRelease: true, version: '0.1.0', reason: 'bootstrap release' },
      { ...plan, version: '0.1.0', reason: 'retry existing source tag' },
      { ...plan, version: '0.2.0' },
      { shouldRelease: false, previousTag: 'git-graph/v0.1.0', reason: 'no release-relevant changes' },
    ]) expect(await refinePlan(graph, unchanged, dependencies)).toEqual(unchanged);
    expect(builds).toBe(count);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('skips comparison when the source floor is above the published version', async () => {
  const plan: ReleasePlan = { shouldRelease: true, version: '0.1.6', previousTag: 'git-graph/v0.1.5', reason: 'release-relevant changes' };
  let builds = 0;
  const dependencies = { git: () => { throw new Error('unexpected git call'); }, buildPackage: async () => { builds++; return ''; } };
  expect(await refinePlan(graph, plan, dependencies, '0.1.6')).toEqual(plan);
  expect(await refinePlan(graph, { ...plan, version: '0.2.0' }, dependencies, '0.2.0')).toEqual({ ...plan, version: '0.2.0' });
  expect(builds).toBe(0);
});
test('runs comparison when the source floor equals the published version', async () => {
  const plan: ReleasePlan = { shouldRelease: true, version: '0.1.6', previousTag: 'git-graph/v0.1.5', reason: 'release-relevant changes' };
  const dependencies = { git: () => { throw new Error('missing'); }, buildPackage: async () => '' };
  expect(await refinePlan(graph, plan, dependencies, '0.1.5')).toMatchObject({ shouldRelease: true, reason: 'release-relevant changes (no published package to compare)' });
});
test('a failing comparison keeps only that plugin released and refines the others', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'refine-isolation-'));
  const spy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await writeFile(resolve(root, 'file'), 'content');
    const hash = (await packagedFiles(root)).get('file')!;
    const fake = (args: string[]): string => {
      if (args[0] === 'rev-parse') return 'commit';
      if (args[0] === 'show') return JSON.stringify({ version: '0.1.0' });
      if (args[0] === 'ls-tree') return `100644 blob ${hash}\tfile\0`;
      throw new Error(args.join(' '));
    };
    const dependencies = {
      git: fake,
      buildPackage: async (plugin: typeof graph) => {
        if (plugin.id === 'git-graph') throw new Error('build exploded');
        return root;
      },
    };
    const graphPlan: ReleasePlan = { shouldRelease: true, version: '0.1.1', previousTag: 'git-graph/v0.1.0', reason: 'release-relevant changes' };
    const antiPlan: ReleasePlan = { shouldRelease: true, version: '0.1.1', previousTag: 'antigravity/v0.1.0', reason: 'release-relevant changes' };
    expect(await refinePluginPlan(graph, graphPlan, dependencies, '0.1.0')).toEqual({ ...graphPlan, reason: 'release-relevant changes (package comparison failed)' });
    expect(spy).toHaveBeenCalledWith('git-graph: package comparison failed: build exploded');
    expect(await refinePluginPlan(anti, antiPlan, dependencies, '0.1.0')).toMatchObject({ shouldRelease: false, reason: 'package unchanged since antigravity/v0.1.0' });
  } finally {
    spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
const git = (tags: string[], commits: Record<string, string>, changed: string[], history: Record<string, string[]> = {}, trees: Record<string, string> = {}) => (args: string[]) => {
  if (args[0] === 'tag') return `${tags.filter((tag) => tag.startsWith(args[2]!.slice(0, -1))).join('\n')}\n`;
  if (args[0] === 'rev-list') return `${commits[args.at(-1)!] ?? ''}\n`;
  if (args[0] === 'log') return `${(history[args.at(-1)!] ?? []).map((commit) => `${commit} ${trees[commit] ?? `${commit}-tree`}`).join('\n')}\n`;
  if (args[0] === 'show') return `${trees[args.at(-1)!] ?? `${args.at(-1)!}-tree`}\n`;
  if (args[0] === 'diff') return `${changed.join('\n')}\n`;
  throw new Error(args.join(' '));
};
describe('release planning', () => {
  test('uses the source floor for bootstrap and manually chosen future minor', () => {
    expect(planRelease(graph, 'a', git([], {}, []), '0.1.0')).toMatchObject({ shouldRelease: true, version: '0.1.0' });
    expect(planRelease(graph, 'b', git(['git-graph/v0.1.9'], { 'git-graph/v0.1.9': 'release' }, ['tooling/build.ts'], { b: ['b', 'release'] }), '0.2.0')).toMatchObject({ version: '0.2.0' });
  });
  test('increments only for relevant changes and skips docs', () => {
    const release = { 'git-graph/v0.1.0': 'release' };
    const history = { b: ['b', 'release'] };
    expect(planRelease(graph, 'b', git(['git-graph/v0.1.0'], release, ['README.md'], history), '0.1.0').shouldRelease).toBe(false);
    expect(planRelease(graph, 'b', git(['git-graph/v0.1.0'], release, ['plugins/git-graph/src/a.ts'], history), '0.1.0').version).toBe('0.1.1');
    expect(relevantPath(graph, '.agents/git-graph.md')).toBe(false);
    expect(relevantPath(graph, 'plugins/git-graph/README.md')).toBe(false);
    expect(relevantPath(graph, 'testing/README.md')).toBe(false);
  });
  test('retries an existing source tag at the same version rather than incrementing', () => {
    expect(planRelease(graph, 'same', git(['git-graph/v0.1.0'], { 'git-graph/v0.1.0': 'same' }, ['tooling/build.ts'], { same: ['same'] }), '0.1.0')).toMatchObject({ shouldRelease: true, version: '0.1.0' });
  });
  test('does not let a higher tag release an older source', () => {
    expect(planRelease(graph, 'old', git(['git-graph/v0.1.0', 'git-graph/v0.2.0'], { 'git-graph/v0.1.0': 'old', 'git-graph/v0.2.0': 'new' }, ['tooling/build.ts'], { old: ['old', 'new'] }), '0.1.0')).toMatchObject({ shouldRelease: false, reason: 'source tag is below the latest release' });
  });
  test('skips a stale source before the latest release', () => {
    expect(planRelease(graph, 'old', git(['git-graph/v0.1.1'], { 'git-graph/v0.1.1': 'new' }, ['tooling/build.ts'], { old: ['old'] }), '0.1.0').shouldRelease).toBe(false);
  });
  test('accepts a disconnected source with an ancestor tree identical to the latest release', () => {
    const release = { 'git-graph/v0.1.0': 'published' };
    expect(planRelease(graph, 'source', git(['git-graph/v0.1.0'], release, ['plugins/git-graph/src/a.ts'], { source: ['source', 'replayed'] }, { published: 'published-tree', replayed: 'published-tree' }), '0.1.0').version).toBe('0.1.1');
  });
  test('skips a disconnected source that is itself tree-identical to the latest release', () => {
    const release = { 'git-graph/v0.1.0': 'published' };
    expect(planRelease(graph, 'replayed', git(['git-graph/v0.1.0'], release, [], { replayed: ['replayed'] }, { published: 'published-tree', replayed: 'published-tree' }), '0.1.0')).toMatchObject({ shouldRelease: false, reason: 'no release-relevant changes' });
  });
  test('rejects invalid semantic versions', () => expect(() => nextPatch('0.1')).toThrow('Invalid semantic version'));
});
describe('plugin isolation', () => {
  test('bootstraps antigravity despite graph tags and requests its own pattern', () => {
    const fake = git(['git-graph/v9.0.0'], {}, []);
    const calls: string[][] = [];
    const plan = planRelease(anti, 'source', (args) => { calls.push(args); return fake(args); }, '0.1.0');
    expect(plan).toMatchObject({ shouldRelease: true, version: '0.1.0' });
    expect(calls[0]).toEqual(['tag', '--list', 'antigravity/v*']);
  });
  test('classifies changed paths independently for both plugins', () => {
    const cases: Array<[string, boolean, boolean]> = [
      ['plugins/antigravity/src/a.ts', false, true], ['plugins/git-graph/src/a.ts', true, false],
      ['tooling/build.ts', true, true], ['.github/actions/build/action.yml', true, true],
      ['testing/fixture.ts', true, false], ['plugins/antigravity/README.md', false, false],
      ['.github/screenshots/hero.png', false, false], ['plugins/antigravity/THIRD_PARTY_NOTICES.md', false, true],
    ];
    const tags = ['git-graph/v0.1.0', 'antigravity/v0.1.0'];
    const commits = Object.fromEntries(tags.map((tag) => [tag, 'release']));
    for (const [path, graphRelease, antiRelease] of cases) {
      const fake = git(tags, commits, [path], { source: ['source', 'release'] });
      expect(planRelease(graph, 'source', fake, '0.1.0').shouldRelease).toBe(graphRelease);
      expect(planRelease(anti, 'source', fake, '0.1.0').shouldRelease).toBe(antiRelease);
    }
  });
  test('serializes matrix and all-plugin outputs on single lines', () => {
    const plans = [
      { plugin: graph, plan: { shouldRelease: true, version: '0.1.1', previousTag: 'git-graph/v0.1.0', reason: 'change' } },
      { plugin: anti, plan: { shouldRelease: false, reason: 'none' } },
    ];
    expect(matrixOutput(plans)).toBe(`plugins=${JSON.stringify([{ plugin: 'git-graph', release_version: '0.1.1' }])}\nany=true\n`);
    expect(matrixOutput([{ plugin: anti, plan: { shouldRelease: false, reason: 'none' } }])).toBe('plugins=[]\nany=false\n');
    expect(allPluginsOutput()).toBe(`plugins=${JSON.stringify(plugins.map((plugin) => ({ plugin: plugin.id })))}\n`);
  });
});

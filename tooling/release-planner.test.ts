import { describe, expect, test } from 'bun:test';
import { allPluginsOutput, matrixOutput, nextPatch, planRelease, relevantPath } from './release-planner.js';
import { pluginById, plugins } from './plugins.js';
const graph = pluginById('git-graph');
const anti = pluginById('antigravity');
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

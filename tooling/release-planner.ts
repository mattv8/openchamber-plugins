import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { artifactDirectory, pluginById, plugins, tagPrefix, type PluginRelease } from './plugins.js';
import { packagedFiles, publishedFiles, publishedVersion, samePackage } from './package-diff.js';
import { compareVersions, isVersion, nextPatch } from './version.js';
export { nextPatch } from './version.js';

export type Git = (args: string[]) => string;
export type ReleasePlan = { shouldRelease: boolean; version?: string; previousTag?: string; reason: string };
const excludedPrefixes = ['docs/', '.agents/', '.opencode/', '.github/screenshots/'];
const sharedPrefixes = ['tooling/', '.github/workflows/', '.github/actions/'];
const sharedFiles = ['package.json', 'tsconfig.json', 'bun.lock', 'bun.lockb'];
export const sourceVersion = (plugin: PluginRelease): string => {
  const version = JSON.parse(readFileSync(resolve(import.meta.dir, '..', plugin.sourceDirectory, 'package.json'), 'utf8')).version;
  if (typeof version !== 'string' || !isVersion(version)) throw new Error(`Invalid source package version: ${version}`);
  return version;
};
export const relevantPath = (plugin: PluginRelease, path: string): boolean => {
  if (excludedPrefixes.some((prefix) => path.startsWith(prefix))) return false;
  if (/\.md$/i.test(path) && path !== `${plugin.sourceDirectory}/THIRD_PARTY_NOTICES.md`) return false;
  return path.startsWith(`${plugin.sourceDirectory}/`) || [...plugin.releasePaths, ...sharedPrefixes].some((prefix) => path.startsWith(prefix)) || sharedFiles.includes(path);
};
export const planRelease = (plugin: PluginRelease, source: string, git: Git, floor = sourceVersion(plugin)): ReleasePlan => {
  if (!isVersion(floor)) throw new Error(`Invalid source package version: ${floor}`);
  const prefix = tagPrefix(plugin);
  const tags = git(['tag', '--list', `${prefix}*`]).trim().split('\n').filter((tag) => tag.startsWith(prefix) && isVersion(tag.slice(prefix.length)))
    .sort((a, b) => compareVersions(a.slice(prefix.length), b.slice(prefix.length)));
  const previousTag = tags.at(-1);
  if (!previousTag) return { shouldRelease: true, version: floor, reason: 'bootstrap release' };
  const previousCommit = git(['rev-list', '-n', '1', previousTag]).trim();
  const sourceTag = [...tags].reverse().find((tag) => git(['rev-list', '-n', '1', tag]).trim() === source);
  if (sourceTag && sourceTag !== previousTag) return { shouldRelease: false, previousTag, reason: 'source tag is below the latest release' };
  const sourceHistory = git(['log', '--format=%H %T', source]).trim().split('\n').filter(Boolean)
    .map((line) => line.split(/\s+/, 2));
  const previousTree = git(['show', '-s', '--format=%T', previousCommit]).trim();
  if (!sourceHistory.some(([commit, tree]) => commit === previousCommit || tree === previousTree)) {
    return { shouldRelease: false, previousTag, reason: 'source predates latest release' };
  }
  if (sourceTag) return { shouldRelease: true, version: sourceTag.slice(prefix.length), previousTag, reason: 'retry existing source tag' };
  const changed = git(['diff', '--no-renames', '--name-only', `${previousTag}..${source}`]).trim().split('\n').filter(Boolean);
  if (!changed.some((path) => relevantPath(plugin, path))) return { shouldRelease: false, previousTag, reason: 'no release-relevant changes' };
  const candidate = nextPatch(previousTag.slice(prefix.length));
  return { shouldRelease: true, version: compareVersions(floor, candidate) > 0 ? floor : candidate, previousTag, reason: 'release-relevant changes' };
};
export type RefineDependencies = { git: Git; buildPackage: (plugin: PluginRelease, version: string) => Promise<string> };
export const refinePlan = async (plugin: PluginRelease, plan: ReleasePlan, dependencies: RefineDependencies, floor = sourceVersion(plugin)): Promise<ReleasePlan> => {
  if (!plan.shouldRelease || plan.reason !== 'release-relevant changes' || !plan.previousTag) return plan;
  const previousVersion = plan.previousTag.slice(tagPrefix(plugin).length);
  if (plan.version !== nextPatch(previousVersion) || compareVersions(floor, previousVersion) > 0) return plan;
  const files = publishedFiles(plugin, dependencies.git);
  if (!files || publishedVersion(plugin, dependencies.git) !== previousVersion) {
    return { ...plan, reason: 'release-relevant changes (no published package to compare)' };
  }
  const directory = await dependencies.buildPackage(plugin, previousVersion);
  return samePackage(await packagedFiles(directory), files) ? { ...plan, shouldRelease: false, reason: `package unchanged since ${plan.previousTag}` } : plan;
};
export const refinePluginPlan = async (plugin: PluginRelease, plan: ReleasePlan, dependencies: RefineDependencies, floor?: string): Promise<ReleasePlan> => {
  try {
    return await refinePlan(plugin, plan, dependencies, floor);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${plugin.id}: package comparison failed: ${message}`);
    return { ...plan, reason: 'release-relevant changes (package comparison failed)' };
  }
};
export const matrixOutput = (plans: readonly { plugin: PluginRelease; plan: ReleasePlan }[]): string => {
  const entries = plans.filter(({ plan }) => plan.shouldRelease).map(({ plugin, plan }) => ({
    plugin: plugin.id, release_version: plan.version,
  }));
  return `plugins=${JSON.stringify(entries)}\nany=${entries.length > 0}\n`;
};
export const allPluginsOutput = (): string => `plugins=${JSON.stringify(plugins.map((plugin) => ({ plugin: plugin.id })))}\n`;
if (import.meta.main) {
  const argument = process.argv[2];
  if (!argument || (argument !== '--all' && argument !== '--matrix' && !plugins.some((plugin) => plugin.id === argument))) {
    throw new Error(`Usage: release-planner.ts <${plugins.map((plugin) => plugin.id).join('|')}> | --matrix | --all`);
  }
  const source = process.env.SOURCE_SHA;
  if (argument !== '--all' && !source) throw new Error('SOURCE_SHA is required');
  const git: Git = (args) => {
    const result = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout);
  };
  let output: string;
  if (argument === '--all') {
    output = allPluginsOutput();
    console.log(output.trimEnd());
  } else if (argument === '--matrix') {
    const buildPackage = async (plugin: PluginRelease, version: string): Promise<string> => {
      for (const script of ['build', 'package']) {
        const result = Bun.spawnSync([process.execPath, `tooling/${script}.ts`, plugin.id], { cwd: resolve(import.meta.dir, '..'), env: { ...process.env, RELEASE_VERSION: version }, stdout: 'pipe', stderr: 'pipe' });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      }
      return resolve(import.meta.dir, '..', artifactDirectory(plugin), 'package');
    };
    const plans = [];
    for (const plugin of plugins) plans.push({ plugin, plan: await refinePluginPlan(plugin, planRelease(plugin, source!, git), { git, buildPackage }) });
    for (const { plugin, plan } of plans) console.log(JSON.stringify({ plugin: plugin.id, ...plan }));
    output = matrixOutput(plans);
  } else {
    const plan = planRelease(pluginById(argument), source!, git);
    console.log(JSON.stringify(plan));
    output = `should_release=${plan.shouldRelease}\nrelease_version=${plan.version ?? ''}\nprevious_tag=${plan.previousTag ?? ''}\nsource_sha=${source}\n`;
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
}

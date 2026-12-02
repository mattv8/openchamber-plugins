import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { archiveName, artifactDirectory, pluginById, type PluginRelease } from './plugins.js';

interface ProvenanceOptions {
  readonly plugin: PluginRelease;
  readonly root: string;
  readonly sourceSHA: string;
  readonly workflowURL: string;
  readonly githubOutput?: string;
}

const assertSourceSHA = (sourceSHA: string): void => {
  if (!/^[0-9a-f]{40}$/.test(sourceSHA)) throw new Error(`Invalid source SHA: ${sourceSHA}`);
};

const assertWorkflowURL = (workflowURL: string): void => {
  if (workflowURL.trim() === '') throw new Error('Workflow URL is required');
};

const readPluginVersion = async (directory: string): Promise<string> => {
  const manifest = await Bun.file(resolve(directory, 'package/package.json')).json();
  if (typeof manifest.version !== 'string') throw new Error(`Missing version in ${directory}/package/package.json`);
  return manifest.version;
};

const readHostSHA = async (root: string, plugin: PluginRelease): Promise<string | undefined> => {
  if (plugin.hostTest === undefined) return undefined;
  const lock = await Bun.file(resolve(root, 'testing/hosts.lock.json')).json();
  const revision = lock?.[plugin.hostTest]?.revision;
  if (typeof revision !== 'string') throw new Error(`Missing ${plugin.hostTest} host revision in testing/hosts.lock.json`);
  return revision;
};

const sha256Of = async (file: string): Promise<string> =>
  createHash('sha256').update(Buffer.from(await Bun.file(file).arrayBuffer())).digest('hex');

export const writeProvenance = async (options: ProvenanceOptions): Promise<string> => {
  assertSourceSHA(options.sourceSHA);
  assertWorkflowURL(options.workflowURL);
  const { plugin, root } = options;
  const directory = resolve(root, artifactDirectory(plugin));
  const archive = archiveName(plugin);
  const digest = await sha256Of(resolve(directory, archive));
  const pluginVersion = await readPluginVersion(directory);
  const hostSHA = await readHostSHA(root, plugin);
  const provenance = {
    sourceSHA: options.sourceSHA,
    pluginVersion,
    workflowURL: options.workflowURL,
    archive: { name: archive, sha256: digest },
    ...(hostSHA === undefined ? {} : { hostSHA }),
  };
  await Bun.write(resolve(directory, `${archive}.sha256`), `${digest}  ${archive}\n`);
  await Bun.write(resolve(directory, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  if (options.githubOutput !== undefined) await appendFile(options.githubOutput, `plugin_sha256=${digest}\nhost_test=${plugin.hostTest ?? ''}\n`);
  return digest;
};

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

if (import.meta.main) {
  const plugin = pluginById(process.argv.at(2) ?? '');
  const githubOutput = process.env.GITHUB_OUTPUT;
  const digest = await writeProvenance({
    plugin,
    root: resolve(import.meta.dir, '..'),
    sourceSHA: requireEnv('SOURCE_SHA'),
    workflowURL: requireEnv('WORKFLOW_URL'),
    ...(githubOutput ? { githubOutput } : {}),
  });
  console.log(`Wrote provenance for ${plugin.displayName} (${digest}).`);
}

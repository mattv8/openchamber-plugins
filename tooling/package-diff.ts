import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { distributionBranch, type PluginRelease } from './plugins.js';
import type { Git } from './release-planner.js';

export const comparablePath = (path: string): boolean => !/\.md$/i.test(path) || path === 'THIRD_PARTY_NOTICES.md';
const publishedRef = (plugin: PluginRelease): string => `refs/remotes/origin/${distributionBranch(plugin)}`;
const refExists = (plugin: PluginRelease, git: Git): boolean => {
  try { git(['rev-parse', '--verify', publishedRef(plugin)]); return true; } catch { return false; }
};
export const publishedFiles = (plugin: PluginRelease, git: Git): Map<string, string> | undefined => {
  if (!refExists(plugin, git)) return undefined;
  const entries = git(['ls-tree', '-r', '-z', publishedRef(plugin)]).split('\0').filter(Boolean);
  return new Map(entries.map((entry) => {
    const tab = entry.indexOf('\t');
    return [entry.slice(tab + 1), entry.slice(0, tab).split(' ')[2]!] as const;
  }));
};
export const publishedVersion = (plugin: PluginRelease, git: Git): string | undefined => {
  if (!refExists(plugin, git)) return undefined;
  try {
    const value: unknown = JSON.parse(git(['show', `${publishedRef(plugin)}:package.json`]));
    if (typeof value === 'object' && value !== null && 'version' in value && typeof value.version === 'string') return value.version;
  } catch { return undefined; }
  return undefined;
};
export const packagedFiles = async (directory: string): Promise<Map<string, string>> => {
  const files = new Map<string, string>();
  const walk = async (relative: string): Promise<void> => {
    for (const entry of await readdir(resolve(directory, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else {
        const bytes = await readFile(resolve(directory, path));
        files.set(path, createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'));
      }
    }
  };
  await walk('');
  return files;
};
export const samePackage = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean => {
  const left = [...a].filter(([path]) => comparablePath(path));
  const right = [...b].filter(([path]) => comparablePath(path));
  return left.length === right.length && left.every(([path, hash]) => b.get(path) === hash);
};

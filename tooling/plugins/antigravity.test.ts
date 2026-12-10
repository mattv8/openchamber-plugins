import { expect, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { antigravityManifest, assertAntigravityBrowserBundle, assertAntigravityImports, assertAntigravityManifest, validateAntigravityTree } from './antigravity.js';

test('the release manifest declares the provider contributions', async () => {
  const manifest = antigravityManifest();
  await expect(assertAntigravityManifest(manifest)).resolves.toBeUndefined();
  expect(manifest.description).toBe('Runs Google Antigravity models through the Antigravity CLI on this computer.');
  expect(manifest.openchamber.contributes).toMatchObject({
    panel: { id: 'antigravity', name: 'Google Antigravity', icon: 'assets/antigravity.svg' },
    opencodePlugin: 'dist/plugin',
    providerLogos: { antigravity: 'assets/antigravity.svg' },
    capabilities: ['sessions'],
    statusSection: { entry: 'dist/status/long-running.html', title: 'Long-running tools', height: 96, defaultExpanded: true, requiresProject: true },
  });
});

test('the release manifest requires the status section and sessions capability', async () => {
  const missingCapability = antigravityManifest();
  missingCapability.openchamber.contributes.capabilities = [];
  await expect(assertAntigravityManifest(missingCapability)).rejects.toThrow();
  const missingEntry = antigravityManifest();
  missingEntry.openchamber.contributes.statusSection.entry = '';
  await expect(assertAntigravityManifest(missingEntry)).rejects.toThrow();
});

test('the release manifest applies a valid release version and rejects lower versions', () => {
  const previous = process.env.RELEASE_VERSION;
  try {
    process.env.RELEASE_VERSION = '0.3.0';
    expect(antigravityManifest().version).toBe('0.3.0');
    process.env.RELEASE_VERSION = '0.0.0';
    expect(() => antigravityManifest()).toThrow('cannot be below');
    process.env.RELEASE_VERSION = 'invalid';
    expect(() => antigravityManifest()).toThrow('Invalid RELEASE_VERSION');
  } finally {
    if (previous === undefined) delete process.env.RELEASE_VERSION;
    else process.env.RELEASE_VERSION = previous;
  }
});

test('the release manifest rejects missing and extra tool matches', async () => {
  const manifest = antigravityManifest();
  const tools = manifest.openchamber.contributes.tools;
  manifest.openchamber.contributes.tools = tools.slice(1);
  await expect(assertAntigravityManifest(manifest)).rejects.toThrow();
  manifest.openchamber.contributes.tools = [...tools, { ...tools[0]!, match: 'antigravity_extra' }];
  await expect(assertAntigravityManifest(manifest)).rejects.toThrow();
});

test('the release manifest rejects a duplicated tool match', async () => {
  const manifest = antigravityManifest();
  const tools = manifest.openchamber.contributes.tools;
  manifest.openchamber.contributes.tools = [...tools, { ...tools[0]! }];
  await expect(assertAntigravityManifest(manifest)).rejects.toThrow();
});

test('the plugin bundle imports only node builtins', () => {
  expect(() => assertAntigravityImports('import fs from "node:fs"; import("node:path")')).not.toThrow();
  expect(() => assertAntigravityImports('import x from "external"')).toThrow();
  expect(() => assertAntigravityImports('import("external")')).toThrow();
  expect(() => assertAntigravityImports('import(name)')).toThrow();
  expect(() => assertAntigravityImports('import /* comment */ (name)')).toThrow();
  expect(() => assertAntigravityImports('import("node:fs" + name)')).toThrow();
  expect(() => assertAntigravityImports('require(name)')).toThrow();
  expect(() => assertAntigravityImports('module.require(name)')).toThrow();
  expect(() => assertAntigravityImports('module["require"](x)')).toThrow();
  expect(() => assertAntigravityImports("module['require'](x)")).toThrow();
  expect(() => assertAntigravityImports('module[`require`](x)')).toThrow();
  expect(() => assertAntigravityImports('m["createRequire"]')).toThrow();
  expect(() => assertAntigravityImports('import { createRequire as loader } from "node:module"')).toThrow();
  expect(() => assertAntigravityImports('const loader = createRequire(import.meta.url); loader(name)')).toThrow();
  expect(() => assertAntigravityImports('const s = `text ${require(name)}`')).toThrow();
  expect(() => assertAntigravityImports('const r = /[//]/; require(name)')).toThrow();
  expect(() => assertAntigravityImports('import x from "node:fs"; await import("node:path"); require("node:os")')).not.toThrow();
  expect(() => assertAntigravityImports('import "node:test"')).not.toThrow();
  expect(() => assertAntigravityImports('import "fs"')).toThrow();
  expect(() => assertAntigravityImports('const s = \'import("x")\'; // import("x")\n/* require(name) */')).not.toThrow();
  expect(() => assertAntigravityImports('const s = `import("x")`')).not.toThrow();
  expect(() => assertAntigravityImports('const s = "createRequire module.require("; // createRequire module.require(')).not.toThrow();
  expect(() => assertAntigravityImports('import y from "zod"')).toThrow();
});

test('the browser bundle rejects module loads and source maps', () => {
  for (const source of [
    'import fs from "node:fs"', 'require("fs")', 'module.require("fs")',
    'import("fs")', 'import /* comment */ ("fs")', '//# sourceMappingURL=main.js.map',
  ]) expect(() => assertAntigravityBrowserBundle(source)).toThrow();
  expect(() => assertAntigravityBrowserBundle('const text = "require( is text";')).not.toThrow();
});

test('importing the tooling module does not load the plugin SDK', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'antigravity-module-'));
  try {
    await mkdir(resolve(root, 'tooling/plugins'), { recursive: true });
    await copyFile(resolve(import.meta.dir, 'antigravity.ts'), resolve(root, 'tooling/plugins/antigravity.ts'));
    await copyFile(resolve(import.meta.dir, '../version.ts'), resolve(root, 'tooling/version.ts'));
    await copyFile(resolve(import.meta.dir, '../archive.ts'), resolve(root, 'tooling/archive.ts'));
    await mkdir(resolve(root, 'plugins/antigravity/src/plugin'), { recursive: true });
    await copyFile(resolve(import.meta.dir, '../../plugins/antigravity/src/plugin/tool-name.ts'), resolve(root, 'plugins/antigravity/src/plugin/tool-name.ts'));
    const result = Bun.spawnSync([process.execPath, '-e', `await import(${JSON.stringify(resolve(root, 'tooling/plugins/antigravity.ts'))})`], { cwd: root });
    expect(result.exitCode).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('release validation rejects a missing plugin entry', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'antigravity-release-'));
  try {
    await writeFile(resolve(root, 'package.json'), JSON.stringify(antigravityManifest()));
    await mkdir(resolve(root, 'dist/manifests'), { recursive: true });
    for (const file of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'dist/manifests/package.json']) {
      await writeFile(resolve(root, file), '');
    }
    await expect(validateAntigravityTree(root)).rejects.toThrow('dist/plugin/index.js');
    await mkdir(resolve(root, 'dist/plugin'), { recursive: true });
    await writeFile(resolve(root, 'dist/plugin/index.js'), '');
    await writeFile(resolve(root, 'dist/plugin/package.json'), '');
    await expect(validateAntigravityTree(root)).rejects.toThrow('dist/status/long-running.html');
    await mkdir(resolve(root, 'dist/status'), { recursive: true });
    await writeFile(resolve(root, 'dist/status/long-running.html'), '');
    await expect(validateAntigravityTree(root)).rejects.toThrow('dist/status/main.js');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('release validation rejects unsafe status scripts and maps', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'antigravity-browser-'));
  try {
    const manifest = JSON.stringify(antigravityManifest());
    for (const directory of ['dist/manifests', 'dist/plugin', 'dist/status', 'assets']) {
      await mkdir(resolve(root, directory), { recursive: true });
    }
    for (const [file, text] of Object.entries({
      'package.json': manifest, 'dist/manifests/package.json': manifest,
      'README.md': '', 'LICENSE': '', 'THIRD_PARTY_NOTICES.md': '',
      'dist/plugin/index.js': '', 'dist/plugin/package.json': '{ "type": "module" }\n',
      'dist/status/long-running.html': '', 'dist/status/main.js': 'require("node:fs")',
      'assets/antigravity.svg': '<svg/>',
    })) await writeFile(resolve(root, file), text);
    await expect(validateAntigravityTree(root)).rejects.toThrow('Browser bundle');
    await writeFile(resolve(root, 'dist/status/main.js'), '');
    await writeFile(resolve(root, 'dist/status/main.js.map'), '');
    await expect(validateAntigravityTree(root)).rejects.toThrow('Forbidden release asset');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

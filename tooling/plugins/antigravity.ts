import { createRequire, isBuiltin } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { parseManifestJson } from '@openchamber/sdk/schemas';
import ts from 'typescript';
import { TOOL_NAMES } from '../../plugins/antigravity/src/plugin/tool-name.js';
import { resolveReleaseVersion } from '../version.js';
import { writeChecksum } from '../archive.js';

const root = resolve(import.meta.dir, '../..');
const plugin = resolve(root, 'plugins/antigravity');
const logoLimit = 1024 * 1024;

export const antigravityManifest = () => {
  const source = JSON.parse(readFileSync(resolve(plugin, 'package.json'), 'utf8'));
  return {
    name: source.name as string,
    version: resolveReleaseVersion(source.version as string),
    description: source.description as string,
    type: 'module',
    openchamber: source.openchamber as {
      apiVersion: number;
      engines: { openchamber: string };
      contributes: {
        panel: { id: string; name: string; icon: string };
        capabilities: string[];
        statusSection: { entry: string; title: string; height: number; defaultExpanded: boolean; requiresProject: boolean };
        opencodePlugin: string;
        providerLogos: { antigravity: string };
        tools: { match: string; name: string; icon: string; subtitle: string; output: string; language?: string }[];
      };
    },
  };
};

export const assertAntigravityManifest = async (manifest: unknown): Promise<void> => {
  const require = createRequire(resolve(plugin, 'package.json'));
  const { parseManifestJson: parse } = await import(require.resolve('@openchamber/sdk/schemas')) as { parseManifestJson: typeof parseManifestJson };
  const result = parse(JSON.stringify(manifest));
  if (!result.ok) throw new Error(`Invalid Antigravity manifest: ${result.code}: ${result.message}`);
  const contributes = result.manifest.contributes;
  if (!('opencodePlugin' in contributes) || !('providerLogos' in contributes)) throw new Error('Missing Antigravity contributions');
  if (!contributes.capabilities?.includes('sessions') || !contributes.statusSection || typeof contributes.statusSection !== 'object' || contributes.statusSection.entry !== 'dist/status/long-running.html') throw new Error('Missing Antigravity status section or sessions capability');
  const matchList = contributes.tools?.map((rule) => rule.match) ?? [];
  const matches = new Set(matchList);
  if (matchList.length !== TOOL_NAMES.length || matches.size !== TOOL_NAMES.length || TOOL_NAMES.some((name) => !matches.has(name))) throw new Error('Invalid Antigravity tool matches');
};

const assertLiteralModuleCalls = (source: string): void => {
  const file = ts.createSourceFile('bundle.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === 'createRequire') {
      throw new Error('Plugin bundle references createRequire');
    }
    if (ts.isElementAccessExpression(node) && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
      && node.argumentExpression.text === 'createRequire') {
      throw new Error('Plugin bundle references createRequire');
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if ((ts.isPropertyAccessExpression(callee) && callee.name.text === 'require')
        || (ts.isElementAccessExpression(callee) && (ts.isStringLiteral(callee.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(callee.argumentExpression)) && callee.argumentExpression.text === 'require')) {
        throw new Error('Plugin bundle calls a require property');
      }
      const isModuleLoad = node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require');
      if (isModuleLoad && (node.arguments.length !== 1 || !node.arguments[0] || !ts.isStringLiteral(node.arguments[0]))) {
        throw new Error('Plugin bundle contains a nonliteral module load');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
};

export const assertAntigravityImports = (source: string): void => {
  assertLiteralModuleCalls(source);
  const imports = new Bun.Transpiler({ loader: 'js' }).scanImports(source);
  for (const item of imports) {
    if (!item.path.startsWith('node:') || !isBuiltin(item.path)) {
      throw new Error(`Plugin bundle contains external import: ${item.path}`);
    }
  }
};

export const assertAntigravityBrowserBundle = (source: string): void => {
  if (/sourceMappingURL\s*=/.test(source)) throw new Error('Browser bundle contains a source map reference');
  const file = ts.createSourceFile('status.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.startsWith('node:')) {
      throw new Error('Browser bundle imports a Node module');
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require') ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === 'require') ||
        (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) && callee.argumentExpression.text === 'require')) {
        throw new Error('Browser bundle contains a module load');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
};

const validateFiles = async (directory: string): Promise<void> => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.name === 'node_modules' || entry.name === 'fixtures' || entry.name.endsWith('.map')) {
      throw new Error(`Forbidden release asset: ${path}`);
    }
    if (entry.isDirectory()) await validateFiles(path);
  }
};

export const validateAntigravityTree = async (root: string): Promise<void> => {
  for (const file of ['package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'dist/manifests/package.json', 'dist/plugin/index.js', 'dist/plugin/package.json', 'dist/status/long-running.html', 'dist/status/main.js', 'assets/antigravity.svg']) {
    if (!existsSync(resolve(root, file))) throw new Error(`Missing release asset: ${file}`);
  }
  const manifest = await Bun.file(resolve(root, 'package.json')).json();
  await assertAntigravityManifest(manifest);
  const packed = await Bun.file(resolve(root, 'dist/manifests/package.json')).json();
  if (JSON.stringify(manifest) !== JSON.stringify(packed)) throw new Error('Release manifests differ');
  const packageJson = await Bun.file(resolve(root, 'dist/plugin/package.json')).text();
  if (packageJson !== '{ "type": "module" }\n') throw new Error('Invalid plugin package.json');
  const size = (await stat(resolve(root, 'assets/antigravity.svg'))).size;
  if (!size || size > logoLimit) throw new Error('Invalid provider logo size');
  assertAntigravityImports(await Bun.file(resolve(root, 'dist/plugin/index.js')).text());
  assertAntigravityBrowserBundle(await Bun.file(resolve(root, 'dist/status/main.js')).text());
  await validateFiles(root);
};

export async function buildAntigravity(): Promise<void> {
  const output = resolve(plugin, 'dist');
  await rm(output, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [resolve(plugin, 'src/plugin/index.ts')], outdir: resolve(output, 'plugin'),
    naming: 'index.js', format: 'esm', target: 'node', minify: false, splitting: false,
  });
  if (!result.success) throw new Error(`Antigravity bundling failed: ${result.logs.join('\n')}`);
  assertAntigravityImports(await Bun.file(resolve(output, 'plugin/index.js')).text());
  await Bun.write(resolve(output, 'plugin/package.json'), '{ "type": "module" }\n');
  const status = await Bun.build({
    entrypoints: [resolve(plugin, 'src/status/main.ts')], outdir: resolve(output, 'status'),
    naming: 'main.js', format: 'iife', target: 'browser', minify: true, splitting: false, sourcemap: 'none',
  });
  if (!status.success) throw new Error(`Antigravity status bundling failed: ${status.logs.join('\n')}`);
  assertAntigravityBrowserBundle(await Bun.file(resolve(output, 'status/main.js')).text());
  await validateFiles(resolve(output, 'status'));
  await cp(resolve(plugin, 'status/long-running.html'), resolve(output, 'status/long-running.html'));
  const manifest = antigravityManifest();
  await assertAntigravityManifest(manifest);
  await mkdir(resolve(output, 'manifests'), { recursive: true });
  await Bun.write(resolve(output, 'manifests/package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Built ${output}`);
}

export async function packageAntigravity(): Promise<string> {
  const output = resolve(root, 'artifacts/antigravity');
  const packageRoot = resolve(output, 'package');
  if (!existsSync(resolve(plugin, 'dist/plugin/index.js'))) throw new Error('Package is blocked: run bun run build -- antigravity first.');
  await rm(output, { recursive: true, force: true });
  await mkdir(packageRoot, { recursive: true });
  for (const file of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'dist', 'assets']) {
    await cp(resolve(plugin, file), resolve(packageRoot, file), { recursive: true });
  }
  await Bun.write(resolve(packageRoot, 'package.json'), `${JSON.stringify(antigravityManifest(), null, 2)}\n`);
  await validateAntigravityTree(packageRoot);
  const archive = resolve(output, 'antigravity.zip');
  const result = Bun.spawnSync(['zip', '-qr', archive, '.'], { cwd: packageRoot });
  if (result.exitCode !== 0) throw new Error('zip failed for Antigravity');
  await writeChecksum(archive);
  console.log(`Prepared ${archive}`);
  return archive;
}

export async function validateAntigravity(): Promise<void> {
  for (const file of ['package.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'assets/antigravity.svg']) {
    if (!existsSync(resolve(plugin, file))) throw new Error(`Missing required release file: ${file}`);
  }
  await assertAntigravityManifest(antigravityManifest());
  const packageRoot = resolve(root, 'artifacts/antigravity/package');
  if (existsSync(packageRoot)) await validateAntigravityTree(packageRoot);
  console.log('Antigravity manifest and release assets are valid.');
}

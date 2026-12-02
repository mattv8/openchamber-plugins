import { plugins } from './plugins.js';

const target = process.argv.at(2);
const plugin = plugins.find((entry) => entry.id === target);
if (!plugin) throw new Error(`Usage: bun run package -- <${plugins.map((entry) => entry.id).join(' | ')}>`);
await plugin.package();

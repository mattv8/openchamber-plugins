import { pluginById, plugins } from './plugins.js';

const target = process.argv.at(2);
if (target === '--all') {
  for (const plugin of plugins) await plugin.build();
} else {
  await (target === undefined ? plugins[0]! : pluginById(target)).build();
}

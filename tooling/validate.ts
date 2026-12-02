import { plugins } from './plugins.js';

for (const plugin of plugins) await plugin.validate();

import { expect, test } from 'bun:test';
import { scenarioFor } from './index.js';

test('selects the Git Graph scenario and rejects unknown plugins', () => {
  expect(scenarioFor('git-graph').pluginId).toBe('git-graph');
  expect(scenarioFor('antigravity').pluginId).toBe('antigravity');
  expect(() => scenarioFor('missing')).toThrow('No host scenario for plugin: missing');
});

test('Antigravity accepts the OpenCode plugin and usage service capabilities and no UI contribution', () => {
  const scenario = scenarioFor('antigravity');
  const guest = { id: 'antigravity', capabilities: { requested: ['service', 'opencodePlugin'] } };
  expect(() => scenario.assertInstalled(guest)).not.toThrow();
  expect(() => scenario.assertInstalled({ ...guest, capabilities: { requested: ['opencodePlugin'] } })).toThrow();
  expect(() => scenario.assertInstalled({ ...guest, capabilities: { requested: [] } })).toThrow();
  expect(() => scenario.assertInstalled({ ...guest, entry: 'panel' })).toThrow();
  expect(scenario.supportsElectron).toBeUndefined();
});

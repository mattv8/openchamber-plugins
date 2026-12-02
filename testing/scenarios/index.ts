import { gitGraphScenario } from './git-graph.js';
import { antigravityScenario } from './antigravity.js';
import type { HostScenario } from './types.js';

const scenarios: readonly HostScenario[] = [gitGraphScenario, antigravityScenario];

export function scenarioFor(pluginId: string): HostScenario {
  const scenario = scenarios.find((entry) => entry.pluginId === pluginId);
  if (!scenario) throw new Error(`No host scenario for plugin: ${pluginId}`);
  return scenario;
}

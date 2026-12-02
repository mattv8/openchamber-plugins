import type { Page } from 'playwright';
import type { InstalledGuest } from '../../plugins/git-graph/tests/integration/host-fixture-contracts.js';

export interface ScenarioContext {
  page: Page;
  evidenceRoot: string;
  fixture: string;
  root: string;
}

export interface HostScenario {
  pluginId: string;
  supportsElectron?: boolean;
  environment?(run: { root: string }): NodeJS.ProcessEnv;
  prepareFixture(root: string): Promise<string>;
  assertInstalled(guest: InstalledGuest): void;
  sessionTitle: string;
  sessionByUrl?: boolean;
  verify(context: ScenarioContext): Promise<string[]>;
  attachEvidence?(page: Page, fixture: string): string[];
  afterCleanup?(run: { root: string }): Promise<string[]>;
}

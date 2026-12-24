/** Who a test build is: see shared/app-identity.ts, whose place this file takes. */
import type { AppIdentity } from '../../shared/app-identity';

export const IDENTITY: AppIdentity = {
  folder: 'signals-and-sorcery-test',
  displayName: 'TEST BUILD - Signals & Sorcery Studio',
  projects: 'Signals and Sorcery Test',
  exports: 'Signals & Sorcery Test Exports',
  logs: 'Signals & Sorcery Test',
  ports: { engine: 12410, api: 12430, mcp: 12440 },
  test: true,
};

/** The normal app's names, for what a test build must keep away from. */
export const NORMAL = { folder: 'signals-and-sorcery', projects: 'Signals and Sorcery' } as const;

/**
 * @jest-environment node
 *
 * S-496 legacy pin: with no core project open (the flag off, or a legacy project), the four tools S6 routes run their
 * legacy handlers exactly as before, no core app-data call is made, the scene musical-context IPC channels stay
 * ungated, and no identity state exists.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the engine was called by the registry itself');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { _setCoreAppDataClientForTests, type CoreAppDataClient } from '../../../services/core-app-data';
import { CORE_APP_DATA_TOOL_HANDLERS } from '../core-app-data-handlers';
import { coreIpcRefusal } from '../../../services/project-write-gate';
import { coreIdentityUnavailable, getCurrentCoreProject } from '../../../services/core-project-state';

const registry = ToolRegistry.getInstance();
const ran: string[] = [];

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  ran.length = 0;
  registry.clear();
  for (const name of Object.keys(CORE_APP_DATA_TOOL_HANDLERS)) {
    registry.register({
      name,
      description: name,
      readOnly: name.endsWith('_read') || name.startsWith('get_'),
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        ran.push(name);
        return { success: true, action: name, message: 'legacy ran' };
      },
    } as ToolDefinition);
  }
  const boom = (): never => {
    throw new Error('a core app-data call was made on a legacy project');
  };
  _setCoreAppDataClientForTests({
    getEntityData: boom,
    journalGet: boom,
    journalPut: boom,
    pluginDataGet: boom,
    pluginDataPut: boom,
    resolveIdentity: boom,
  } as unknown as CoreAppDataClient);
});

afterEach(() => {
  _setCoreAppDataClientForTests(null);
  registry.clear();
  jest.restoreAllMocks();
});

describe('no core project open', () => {
  it('get/set_musical_context and the journal tools run their legacy handlers', async () => {
    expect(getCurrentCoreProject()).toBeNull();
    for (const name of Object.keys(CORE_APP_DATA_TOOL_HANDLERS)) {
      const r = await registry.execute(name, name === 'set_musical_context' ? { bpm: 90 } : name === 'sas_project_notes_write' ? { body: 'x' } : {}, { provenance: 'user' });
      expect(r).toMatchObject({ success: true, message: 'legacy ran' });
    }
    expect(ran).toEqual(Object.keys(CORE_APP_DATA_TOOL_HANDLERS));
  });

  it('the scene musical-context IPC channels are not refused, and there is no identity state', () => {
    expect(coreIpcRefusal('project-binding:save-scene-chord-progression')).toBeNull();
    expect(coreIpcRefusal('project-binding:save-scene-genre')).toBeNull();
    expect(coreIdentityUnavailable()).toBeNull();
  });
});

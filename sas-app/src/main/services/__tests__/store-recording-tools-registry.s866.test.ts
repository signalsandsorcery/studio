/**
 * @jest-environment node
 *
 * S-866 A1+A2: the registry under the store-recording lab switch. Off, the store tools answer the preview's words in
 * every state (D-714). On, with a core project open, they run their core handler (core-recording-store-handlers.ts),
 * never the legacy body; with no project open they still answer the preview's words.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
const mockRan: string[] = [];
const mockSeam: { source: (() => unknown) | null } = { source: null };
const mockProject = { marker: 'the open project' };
jest.mock('../core-document-runtime', () => ({ activeCoreDocument: () => ({ doc: { project: mockProject } }) }));
jest.mock('../../tools/core/core-recording-store-handlers', () => ({
  setRecordingProjectSource: (f: () => unknown) => {
    mockSeam.source = f;
  },
  CORE_STORE_RECORDING_TOOL_HANDLERS: Object.fromEntries(
    ['recording_attach', 'recording_audio_delete', 'recording_session_retire', 'recording_sessions', 'recording_start', 'recording_stop', 'recording_store_resolve', 'recording_store_status'].map((n) => [
      n,
      async () => {
        mockRan.push(n);
        return { success: true, action: n, message: 'store handler ran' };
      },
    ])
  ),
}));

import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { setCurrentCoreProject } from '../core-project-state';
import { coreState } from './fixtures/core-s4-fake-core';
import { RECORDING_NO_PROJECT_MESSAGE, RECORDING_PREVIEW_MESSAGE } from '../../../shared/preview/preview-limitations';
import { STORE_RECORDING_ENV } from '../store-recording-lab';

const READS = ['recording_sessions', 'recording_store_status'];
const ISOLATED_AT_START = process.env.SAS_REQUIRE_ISOLATED_HOME;
let registry: ToolRegistry;
let legacy: jest.Mock<() => Promise<OperationResult>>;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  mockRan.length = 0;
  mockSeam.source = null;
  registry = ToolRegistry.getInstance();
  registry.clear();
  legacy = jest.fn(async (): Promise<OperationResult> => ({ success: true, action: 'legacy', message: 'legacy ran' }));
  for (const name of READS) {
    registry.register({ name, description: name, readOnly: true, inputSchema: { type: 'object', properties: {}, required: [] }, handler: legacy } as ToolDefinition);
  }
});

afterEach(() => {
  process.env[STORE_RECORDING_ENV] = '0';
  if (ISOLATED_AT_START === undefined) delete process.env.SAS_REQUIRE_ISOLATED_HOME;
  else process.env.SAS_REQUIRE_ISOLATED_HOME = ISOLATED_AT_START;
  setCurrentCoreProject(null);
  registry.clear();
  jest.restoreAllMocks();
});

describe('the store tools through the registry', () => {
  it('off: the preview words on a core project, no handler runs', async () => {
    setCurrentCoreProject(coreState());
    for (const name of READS) {
      expect(await registry.execute(name, {}, { provenance: 'agent' })).toMatchObject({ success: false, message: RECORDING_PREVIEW_MESSAGE });
    }
    expect(mockRan).toEqual([]);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('on, a core project open: the core handler runs (never the legacy body), and the tool is listed', async () => {
    process.env[STORE_RECORDING_ENV] = '1';
    process.env.SAS_REQUIRE_ISOLATED_HOME = '1';
    setCurrentCoreProject(coreState());
    for (const name of READS) {
      expect(await registry.execute(name, {}, { provenance: 'agent' })).toMatchObject({ success: true, message: 'store handler ran' });
    }
    expect(mockRan).toEqual(READS);
    expect(legacy).not.toHaveBeenCalled();
    // the seam: the registry hands the handlers the open project (they never import the document runtime)
    expect(mockSeam.source?.()).toBe(mockProject);
    const listed = registry.listTools({ includeDeferred: true }).map((t) => t.name);
    for (const name of READS) expect(listed).toContain(name);
  });

  it('a project that can only be read still says which takes wait; adding one is refused', async () => {
    process.env[STORE_RECORDING_ENV] = '1';
    process.env.SAS_REQUIRE_ISOLATED_HOME = '1';
    registry.register({ name: 'recording_attach', description: 'x', inputSchema: { type: 'object', properties: {}, required: [] }, handler: legacy } as ToolDefinition);
    setCurrentCoreProject({ ...coreState(), readOnly: true, readOnlyWhy: 'a write failed' });
    for (const name of READS) expect(await registry.execute(name, {}, { provenance: 'agent' })).toMatchObject({ success: true });
    expect(await registry.execute('recording_attach', {}, { provenance: 'agent' })).toMatchObject({ success: false, error: 'read_only_project' });
    expect(mockRan).toEqual(READS);
  });

  it('on, no project open: refused, saying to open a project (D-878, D-872), and listed as unavailable', async () => {
    process.env[STORE_RECORDING_ENV] = '1';
    process.env.SAS_REQUIRE_ISOLATED_HOME = '1';
    for (const name of READS) {
      expect(await registry.execute(name, {}, { provenance: 'agent' })).toMatchObject({ success: false, message: RECORDING_NO_PROJECT_MESSAGE });
    }
    expect(mockRan).toEqual([]);
    const marked = registry.listTools({ includeDeferred: true, includeUnavailable: true }).filter((t) => READS.includes(t.name));
    for (const t of marked) expect(t.unavailable).toBe(RECORDING_NO_PROJECT_MESSAGE);
  });
});

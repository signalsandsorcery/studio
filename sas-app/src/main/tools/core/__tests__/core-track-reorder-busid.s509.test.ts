/**
 * @jest-environment node
 *
 * S-509 F1 (found by the S8 proof harness, the first run of the app on a real sas-core): `track_reorder` on a core
 * project sent `track.move` WITHOUT `busId` for a track outside a bus, and the core refused the whole batch
 * (`INVALID_PARAMS /intents/0/params/busId: missing field`): `busId` is a required key, a uuid or null
 * (sas-engine-core l2-package crates/model/src/command.rs `"track.move" => ... bus_id: o.opt_uuid("busId")?`,
 * de.rs `opt_str`: `null` → none, absent → missing field). The fake core now refuses an absent key the same way.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { CORE_ROUTED_TOOLS } from '../../tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { type FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';

let fake: FakeCore;
const registry = ToolRegistry.getInstance();

/** Every core-routed tool, registered with a legacy handler that must never run. */
function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const doc = () => peekCoreDocumentStore()?.getDocument();
const verse = () => doc()?.project.decks[0]?.scenes.find((s) => s.id === IDS.verse);

beforeEach(() => {
  jest.spyOn(Math, 'random').mockReturnValue(0.99);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  fake = installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  jest.restoreAllMocks();
});

describe('track_reorder on a core project (S-509 F1)', () => {
  it('every track.move carries busId: null for a track outside a bus, and its bus uuid inside one', async () => {
    const r = await run('track_reorder', { tracks: [IDS.lead2, 'Bass'] });
    expect(r.success).toBe(true);
    const [batch] = fake.submits();
    expect(batch?.command).toBe('intent.batch');
    const moves = (batch?.params as { intents: Array<{ command: string; params: Record<string, unknown> }> }).intents;
    expect(moves.length).toBeGreaterThanOrEqual(2);
    for (const m of moves) {
      expect(m.command).toBe('track.move');
      expect(Object.prototype.hasOwnProperty.call(m.params, 'busId')).toBe(true);
    }
    expect(moves.find((m) => m.params.trackId === IDS.drums)?.params.busId).toBe(IDS.drumBus);
    expect(moves.find((m) => m.params.trackId === IDS.lead2)?.params.busId).toBeNull();
    expect(moves.find((m) => m.params.trackId === IDS.bass)?.params.busId).toBeNull();
    expect(verse()?.tracks.map((t) => t.id)).toEqual([IDS.lead2, IDS.bass, IDS.drums, IDS.lead]);
  });

  it('the fake core refuses a track.move with no busId key, as the core does (the guard has teeth)', async () => {
    const before = doc()?.seq;
    const r = await fake.coreIntentSubmit({ command: 'track.move', params: { trackId: IDS.bass, sceneId: IDS.verse, index: 0 }, actor: 'cli' });
    expect(r).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(doc()?.seq).toBe(before);
  });
});

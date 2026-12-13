/**
 * @jest-environment node
 *
 * S-487 (S4 r3): S3 r3's resolver gate on a core project admits a selector lookup only from a core-routed tool's CORE
 * handler (the registry's runCoreRouted mark AND the ledger's core-routed set), never a blanket allow.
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

import { findTrackBySelector } from '../../lib/prerequisites';
import { runCoreRouted } from '../../../services/core-routed-call';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';

beforeEach(() => {
  jest.spyOn(Math, 'random').mockReturnValue(0.99);
  installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('the resolver gate admits core-routed handlers only', () => {
  it('refuses a lookup outside a core handler, even under a core-routed tool\'s name', async () => {
    const r = await findTrackBySelector('Bass', 'dsl_track_mute');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errorResult.error).toBe('unsupported_in_core_project');
  });

  it('refuses inside the mark when the tool is not core-routed (db_query, a plugin skill)', async () => {
    for (const tool of ['db_query', 'plugin:sas-drum:shuffle']) {
      const r = await runCoreRouted(tool, () => findTrackBySelector('Bass', tool));
      expect(r.ok).toBe(false);
    }
  });

  it('admits a core-routed tool\'s core handler and resolves against the document', async () => {
    const r = await runCoreRouted('dsl_track_mute', () => findTrackBySelector('Bass', 'dsl_track_mute'));
    expect(r.ok && r.trackId).toBe(IDS.bass);
  });
});

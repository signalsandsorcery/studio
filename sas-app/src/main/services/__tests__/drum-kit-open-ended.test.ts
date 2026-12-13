/**
 * Hat interplay — role→openEnded derivation for the single-sound drum sampler.
 *
 * Open-hat tracks must honor note-off (openEnded=false) so the
 * interplay-computed MIDI duration audibly chokes the ring; every other drum
 * role keeps ring-to-sample-end one-shot playback. The derivation reads the
 * CURRENT tracks.role (project-scoped) on every apply, INCLUDING restore:true
 * re-arms — the scene-load replay is what keeps the choke alive across reopen.
 */

const mockDb = {
  prepare: jest.fn(),
};

jest.mock('../plugin-data-service', () => ({
  PluginDataService: class {
    set(): void {
      /* not under test */
    }
  },
}));

jest.mock('../debounced-project-save', () => ({ scheduleProjectSave: jest.fn() }));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn(() => '/THIS-MACHINE/userData'),
}));

// The freeze gate is exercised by drum-kit-restore-freeze-gate.test.ts; here
// it would try to hit the real DB, so stub it out.
jest.mock('../track-freeze-service', () => ({
  autoUnfreezeForSoundEdit: jest.fn().mockResolvedValue(undefined),
}));

import {
  NOTE_OFF_CHOKED_DRUM_ROLES,
  drumRoleHonorsNoteOff,
} from '../../../music-engine/constants/instrument-classification';
import { applyDrumKit } from '../drum-kit-service';
import { applySoundDescriptor, type ApplySoundContext } from '../track-sound-apply';
import type { EngineClient } from '../../../audio-engine/engine-client';

function wireDb(role: string | null): void {
  mockDb.prepare.mockImplementation((sql: string) => {
    if (sql.includes('SELECT role FROM tracks')) {
      return { get: jest.fn().mockReturnValue({ role }) };
    }
    if (sql.includes('SELECT id, scene_id FROM tracks')) {
      return { get: jest.fn().mockReturnValue({ id: 'db-1', scene_id: 'scene-1' }) };
    }
    if (sql.includes('UPDATE tracks')) return { run: jest.fn() };
    throw new Error(`unexpected SQL: ${sql}`);
  });
}

function makeEngine(): EngineClient {
  return {
    getPluginList: jest.fn().mockResolvedValue({ ok: true, data: [{ name: 'Sampler' }] }),
    loadBuiltInPlugin: jest.fn().mockResolvedValue({ ok: true, data: { index: 0 } }),
    setSamplerSingleSound: jest.fn().mockResolvedValue({ ok: true }),
  } as unknown as EngineClient;
}

const BASE = {
  engineTrackId: 'engine-1',
  samplePath: '/packs/drums/hat-open/oh-1.wav',
  projectId: 'proj-1',
  logContext: 'test',
};

function lastOpenEndedArg(engine: EngineClient): unknown {
  const calls = (engine.setSamplerSingleSound as jest.Mock).mock.calls;
  return calls[calls.length - 1][3];
}

describe('drumRoleHonorsNoteOff', () => {
  it('matches hat-open (the only note-off-choked role today)', () => {
    expect(NOTE_OFF_CHOKED_DRUM_ROLES.has('hat-open')).toBe(true);
    expect(drumRoleHonorsNoteOff('hat-open')).toBe(true);
  });

  it('is separator/case-insensitive like normalizePluginRole', () => {
    expect(drumRoleHonorsNoteOff('Hat Open')).toBe(true);
    expect(drumRoleHonorsNoteOff('hat_open')).toBe(true);
    expect(drumRoleHonorsNoteOff('  HAT-OPEN  ')).toBe(true);
  });

  it('rejects every other role and non-values', () => {
    expect(drumRoleHonorsNoteOff('hat-closed')).toBe(false);
    expect(drumRoleHonorsNoteOff('kick')).toBe(false);
    expect(drumRoleHonorsNoteOff('cymbal-crash')).toBe(false);
    expect(drumRoleHonorsNoteOff(null)).toBe(false);
    expect(drumRoleHonorsNoteOff(undefined)).toBe(false);
  });
});

describe('applyDrumKit openEnded derivation', () => {
  beforeEach(() => jest.clearAllMocks());

  it('kick track → openEnded=true (full-body one-shot untouched)', async () => {
    wireDb('kick');
    const engine = makeEngine();
    await applyDrumKit({ ...BASE, engine, samplePath: '/packs/drums/kick/k-1.wav' });
    expect(lastOpenEndedArg(engine)).toBe(true);
  });

  it('hat-closed track → openEnded=true (only the OPEN hat is choked)', async () => {
    wireDb('hat-closed');
    const engine = makeEngine();
    await applyDrumKit({ ...BASE, engine, samplePath: '/packs/drums/hat-closed/ch-1.wav' });
    expect(lastOpenEndedArg(engine)).toBe(true);
  });

  it('missing tracks row (engine-only orphan) → safe default true', async () => {
    mockDb.prepare.mockImplementation((sql: string) => {
      if (sql.includes('SELECT role FROM tracks')) return { get: jest.fn().mockReturnValue(undefined) };
      if (sql.includes('SELECT id, scene_id FROM tracks')) return { get: jest.fn().mockReturnValue(undefined) };
      if (sql.includes('UPDATE tracks')) return { run: jest.fn() };
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const engine = makeEngine();
    await applyDrumKit({ ...BASE, engine });
    expect(lastOpenEndedArg(engine)).toBe(true);
  });
});

describe('applySoundDescriptor drum path openEnded derivation', () => {
  const ctx: ApplySoundContext = {
    projectId: 'proj-1',
    dbId: 'db-1',
    sceneId: 'scene-1',
    pluginId: '@signalsandsorcery/drum-generator',
    label: 'oh-1',
  };

  beforeEach(() => jest.clearAllMocks());

  it('sound-history re-apply on a kick track → openEnded=true', async () => {
    wireDb('kick');
    const engine = makeEngine();
    const res = await applySoundDescriptor(engine, 'engine-1', 'drum', '/packs/drums/kick/k-1.wav', ctx);
    expect(res.ok).toBe(true);
    expect(lastOpenEndedArg(engine)).toBe(true);
  });
});

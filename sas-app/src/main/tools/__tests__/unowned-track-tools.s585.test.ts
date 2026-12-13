/**
 * #585: track_list_unowned lists the tracks no composer panel shows (no owner, an owner that is not installed, or one
 * that is disabled), scoped to a scene, with the project and open epoch it read; it is core-routed and read-only.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from '../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreListUnownedTracks, registryOwnerStatus, unownedFromCoreDocument, type OwnerStatus } from '../unowned-track-tools';
import { PluginRegistry } from '../../services/plugin-registry';
import { CORE_TOOL_HANDLERS } from '../core/core-tool-handlers';
import { CORE_ROUTED_READS, CORE_ROUTED_TOOLS } from '../tool-core-classification';
import type { UnownedTrack } from '../../../shared/types/unowned-tracks';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SHOWN = '@signalsandsorcery/loops';
const GONE = '@signalsandsorcery/synthv-generator';
const OFF = '@signalsandsorcery/stems';
const status: OwnerStatus = (id: string) => (id === SHOWN ? 'shown' : id === OFF ? 'disabled' : 'not_installed');

/** The Song fixture with the Verse's tracks owned: bass by a shown panel, drums by a missing one, lead by a disabled
 * one, lead2 by nobody; the chorus pad by the missing panel too (another scene). */
function fixture(): FakeCoreS6 {
  const f = new FakeCoreS6();
  const scenes = (f.project.decks as Array<{ scenes: Array<Record<string, any>> }>)[0]!.scenes;
  const owners: Record<string, string | null> = { [IDS.bass]: SHOWN, [IDS.drums]: GONE, [IDS.lead]: OFF, [IDS.lead2]: null, [IDS.chorusPad]: GONE };
  for (const s of scenes) {
    for (const t of (s.tracks ?? []) as Array<Record<string, any>>) {
      if (!(t.id in owners)) continue;
      const meta = { ...(t.meta ?? {}) };
      delete meta['app.owner'];
      if (owners[t.id] !== null) meta['app.owner'] = owners[t.id];
      t.meta = meta;
    }
  }
  return f;
}

const byId = (tracks: UnownedTrack[]): Record<string, UnownedTrack> => Object.fromEntries(tracks.map((t) => [t.trackId, t]));

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  uninstallFakeCoreS6();
  jest.restoreAllMocks();
});

describe('track_list_unowned (#585)', () => {
  it('lists the tracks no panel shows, with why, and leaves out the shown panel\'s track', () => {
    installFakeCoreS6(fixture());
    const doc = activeCoreDocument()!.doc;
    const all = byId(unownedFromCoreDocument(doc, status));
    expect(all[IDS.bass]).toBeUndefined();
    expect(all[IDS.drums]).toMatchObject({ ownerPluginId: GONE, reason: 'not_installed', sceneId: IDS.verse });
    expect(all[IDS.lead]).toMatchObject({ ownerPluginId: OFF, reason: 'disabled' });
    expect(all[IDS.lead2]).toMatchObject({ ownerPluginId: null, reason: 'no_owner' });
    expect(all[IDS.chorusPad]).toMatchObject({ reason: 'not_installed', sceneId: IDS.chorus });
  });

  it('scopes to one scene', () => {
    installFakeCoreS6(fixture());
    const doc = activeCoreDocument()!.doc;
    const verse = unownedFromCoreDocument(doc, status, IDS.verse);
    expect(verse.every((t) => t.sceneId === IDS.verse)).toBe(true);
    expect(verse.map((t) => t.trackId)).not.toContain(IDS.chorusPad);
  });

  it('carries the mix the tools take (fader position, mute, solo)', () => {
    installFakeCoreS6(fixture());
    const doc = activeCoreDocument()!.doc;
    const lead2 = byId(unownedFromCoreDocument(doc, status))[IDS.lead2]!;
    const track = doc.project.decks[0]!.scenes[0]!.tracks.find((t) => t.id === IDS.lead2)!;
    expect(lead2.muted).toBe(track.muted);
    expect(lead2.soloed).toBe(track.soloed);
    expect(lead2.volumeDb).toBe(track.levelDb);
    expect(lead2.volume).toBeGreaterThan(0);
  });

  it('answers the open epoch and scene it read, for the caller\'s scope check', async () => {
    installFakeCoreS6(fixture());
    const doc = activeCoreDocument()!.doc;
    const r = await coreListUnownedTracks({ sceneId: IDS.verse }, doc, status);
    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({ openEpoch: doc.openEpoch, sceneId: IDS.verse });
    expect(typeof (r.changes as Record<string, unknown>).projectId).toBe('string');
    expect((r.changes as Record<string, unknown>).count).toBe((r.changes as { tracks: unknown[] }).tracks.length);
  });

  it('reads the app registry: unknown = not installed, disabled = disabled, enabled = shown', () => {
    const regs: Record<string, unknown> = { on: { enabled: true }, off: { enabled: false } };
    jest.spyOn(PluginRegistry.getInstance(), 'get').mockImplementation(((id: string) => regs[id]) as any);
    expect(registryOwnerStatus('on')).toBe('shown');
    expect(registryOwnerStatus('off')).toBe('disabled');
    expect(registryOwnerStatus('gone')).toBe('not_installed');
  });

  it('is core-routed and a read', () => {
    expect(CORE_ROUTED_TOOLS).toContain('track_list_unowned');
    expect(CORE_ROUTED_READS.has('track_list_unowned')).toBe(true);
    expect(typeof CORE_TOOL_HANDLERS.track_list_unowned).toBe('function');
  });
});

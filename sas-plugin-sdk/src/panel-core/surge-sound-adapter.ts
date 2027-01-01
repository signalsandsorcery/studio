/**
 * Surge XT sound adapter — the PanelSoundAdapter shared by every family whose
 * tracks host Surge XT (or a user-picked third-party VST3) as the instrument:
 * synth and bass today.
 *
 * A "sound" is the INSTRUMENT plugin's state: default Surge XT round-trips
 * through the host's wrapped ValueTree format (get/setPluginState); third-party
 * instruments (u-he Diva, Serum, …) need their RAW VST3 state
 * (get/setRawPluginState), which the ValueTree wrapper does not faithfully
 * preserve. A core host identifies the instrument independently of chain order.
 * Matching only 'Surge' silently broke history for custom-instrument tracks
 * pre-split — hence the dual path.
 *
 * @since SDK 2.35.0
 */

import type { PluginHost, TrackSoundSnapshot } from '../types/plugin-sdk.types';
import type { PanelSoundAdapter } from './adapter.types';

interface SynthInstrument {
  index: number;
  isRaw: boolean;
  instrumentId?: string;
}

interface SynthSoundDescriptor {
  state: string;
  stateType?: 'raw' | 'valuetree';
  instrumentId?: string;
}

async function getInstrument(host: PluginHost, trackId: string): Promise<SynthInstrument | null> {
  try {
    const plugins = await host.getTrackPlugins(trackId);
    if (plugins.some((plugin) => plugin.role !== undefined || plugin.instrumentId !== undefined)) {
      const instruments = plugins.filter((plugin) => plugin.role === 'instrument');
      const instrument = instruments[0];
      if (instruments.length !== 1 || !instrument.instrumentId) return null;
      return {
        index: instrument.index,
        isRaw: instrument.type !== 'Internal' || instrument.instrumentId === 'internal:simulacrum',
        instrumentId: instrument.instrumentId,
      };
    }
    const instrument = plugins.find(
      (plugin) => !plugin.name.includes('Volume') && !plugin.name.includes('Pan') && !plugin.name.includes('Level'),
    );
    return instrument
      ? { index: instrument.index, isRaw: !instrument.name.includes('Surge') || instrument.name.includes('Simulacrum') }
      : null;
  } catch {
    return null;
  }
}

/** Match legacy wrapper metadata against the resolved class, independently of names and file paths. */
function matchesLegacyState(state: string, instrumentId: string): boolean {
  if (typeof DOMParser === 'undefined') return false;
  const vst3Class = /^vst3:([0-9a-f]{32})$/.exec(instrumentId)?.[1];
  const auClass = /^au:([0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8})$/i.exec(instrumentId)?.[1];
  if (!vst3Class && !auClass) return false;
  try {
    const plugin = new DOMParser().parseFromString(atob(state), 'application/xml').documentElement;
    const storedUid = plugin.getAttribute('uniqueId');
    if (plugin.tagName !== 'PLUGIN' || plugin.getAttribute('type') !== 'vst'
      || !plugin.getAttribute('state') || storedUid === null || !/^[0-9a-f]{1,8}$/i.test(storedUid)) {
      return false;
    }
    const filename = plugin.getAttribute('filename') ?? '';
    const uid = Number.parseInt(storedUid, 16);
    if (vst3Class) {
      let registryUid = 0;
      for (let offset = 0; offset < vst3Class.length; offset += 8) {
        registryUid = Math.imul(registryUid, 31) + Number.parseInt(vst3Class.slice(offset, offset + 8), 16);
      }
      return !filename.startsWith('AudioUnit:') && uid === (registryUid >>> 0);
    }
    if (!auClass) return false;
    const words = auClass.split('-').map(code => Number.parseInt(code, 16));
    const codes = words.map(word => String.fromCharCode(
      word >>> 24, (word >>> 16) & 255, (word >>> 8) & 255, word & 255,
    ));
    const separator = filename.indexOf('/');
    const registryUid = words.reduce((combined, word) => combined ^ word, 0) >>> 0;
    return filename.startsWith('AudioUnit:') && separator > 0
      && filename.slice(separator + 1) === codes.join(',') && uid === registryUid;
  } catch {
    return false;
  }
}

export interface SurgeSoundAdapterOverrides {
  /** Sound-history cap (default 12 — Surge state blobs are large). */
  historyMax?: number;
  /** Drawer action label (default 'Import Preset'). */
  importSoundLabel?: string;
}

export function createSurgeSoundAdapter(
  host: PluginHost,
  overrides: SurgeSoundAdapterOverrides = {},
): PanelSoundAdapter {
  const apply = async (trackId: string, descriptor: unknown, fromHistory: boolean, writer: PluginHost = host): Promise<void> => {
    const sound = descriptor as SynthSoundDescriptor | null;
    if (typeof sound?.state !== 'string' || sound.state.length === 0) {
      throw new Error('The preset does not contain an instrument state.');
    }
    const { state, stateType, instrumentId } = sound;
    const inst = await getInstrument(writer, trackId);
    if (!inst || (fromHistory && !inst.instrumentId && host.getProjectId?.()?.startsWith('core:'))) {
      throw new Error('The track has no identifiable instrument for this preset.');
    }
    if (instrumentId && instrumentId !== inst.instrumentId) {
      throw new Error('This preset was recorded for a different instrument.');
    }
    // Verified Core rows supply identity. Older hosts use the historical row
    // shape and still accept the descriptors they originally recorded.
    if (fromHistory && inst.instrumentId && !instrumentId
      && (stateType === 'raw' || !matchesLegacyState(state, inst.instrumentId))) {
      throw new Error('The saved preset does not identify a compatible instrument.');
    }
    // Restore through the setter matching how the sound was captured. Absent
    // stateType ⇒ ValueTree (history recorded before the raw/ValueTree split).
    if (stateType === 'raw') await writer.setRawPluginState(trackId, inst.index, state);
    else await writer.setPluginState(trackId, inst.index, state);
  };
  const applySound = (trackId: string, descriptor: unknown): Promise<void> => apply(trackId, descriptor, false);
  return {
    applySound,
    restoreHistorySound: (trackId, descriptor) => apply(trackId, descriptor, true),
    captureSoundDescriptor: async (trackId: string) => {
      const inst = await getInstrument(host, trackId);
      if (!inst) return null;
      // Capture in the instrument's native serialization so restore is faithful.
      const state = inst.isRaw
        ? await host.getRawPluginState(trackId, inst.index)
        : await host.getPluginState(trackId, inst.index);
      return {
        descriptor: {
          state,
          stateType: inst.isRaw ? 'raw' : 'valuetree',
          ...(inst.instrumentId ? { instrumentId: inst.instrumentId } : {}),
        },
      };
    },
    copySnapshot: async (trackId: string, snap: TrackSoundSnapshot, writer: PluginHost = host) => {
      if (snap.kind !== 'preset') return 'default';
      // A new track has the host's built-in synth. A sound of another instrument (a saved song's Surge XT) needs that one
      // first: its state means nothing to any other. The same instrument already there is left alone.
      if (snap.instrument) await writer.setTrackInstrument(trackId, snap.instrument.pluginId);
      await apply(trackId, { state: snap.state, stateType: snap.stateType }, false, writer);
      // Persist the copy as the track's durable preset identity — getTrackSound
      // reads it, and the transition drift re-sync compares identities (an
      // unpersisted copy reads as "no sound" and gets re-pushed every load).
      // Absent stateType ⇒ ValueTree (same fallback applySound uses).
      await writer
        .persistTrackPresetState?.(trackId, {
          state: snap.state,
          stateType: snap.stateType ?? 'valuetree',
          name: snap.label,
        })
        .catch(() => {});
      return snap.label;
    },
    persistDescriptor: async (trackId: string, descriptor: unknown, label: string) => {
      const { state, stateType } = descriptor as { state: string; stateType?: 'raw' | 'valuetree' };
      // Same durable-identity write copySnapshot does, in descriptor space —
      // the linked-sound broadcast persists what it applies so getTrackSound
      // (generation inherit, transitions, agent tools) reads the truth.
      // Absent stateType ⇒ ValueTree (same fallback applySound uses).
      await host
        .persistTrackPresetState?.(trackId, {
          state,
          stateType: stateType ?? 'valuetree',
          name: label,
        })
        .catch(() => {});
    },
    awaitSoundApplied: async (trackId: string, opts?: { timeoutMs?: number }) => {
      // A host without the engine verdict (pre-3.22), or one that can't tell,
      // reads as 'unknown' — the broadcast then behaves exactly as before.
      if (typeof host.awaitStateApplied !== 'function') return 'unknown';
      const inst = await getInstrument(host, trackId);
      if (!inst) return 'unknown';
      try {
        const verdict = await host.awaitStateApplied(trackId, {
          pluginIndex: inst.index,
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
        if (verdict.status === 'verified') return 'verified';
        if (verdict.status === 'not_applied') return 'not_applied';
        return 'unknown';
      } catch {
        return 'unknown';
      }
    },
    descriptorFromSnapshot: (snap: TrackSoundSnapshot) => {
      const preset = snap as Extract<TrackSoundSnapshot, { kind: 'preset' }>;
      return {
        state: preset.state,
        stateType: preset.stateType,
        ...(preset.instrumentId ? { instrumentId: preset.instrumentId } : {}),
      };
    },
    acceptedSnapshotKind: 'preset',
    historyMax: overrides.historyMax ?? 12,
    importSoundLabel: overrides.importSoundLabel ?? 'Import Preset',
    importNoun: 'preset',
    previousSoundLabel: 'Previous preset',
  };
}

/**
 * Sound drawer for a MIDI asset row — the "pick your own sound" affordance.
 *
 * Lists the engine's scanned VST3/AU synths (plus the built-in synth) and
 * loads the chosen one via `host.setTrackInstrument`; "Edit sound" opens the
 * current instrument's native editor. Deliberately minimal — the row's 🎲
 * covers preset rotation; this drawer is for switching to a rompler /
 * other synth entirely.
 */

import React, { useEffect, useState } from 'react';
import type { InstrumentDescriptor, PluginHost } from '@signalsandsorcery/plugin-sdk';
import { palette, styles } from './styles';

export interface SoundDrawerProps {
  host: PluginHost;
  trackId: string;
  /** Called with the instrument's display name after a successful load. */
  onInstrumentChanged: (name: string) => void;
}

const BUILT_IN_LABEL = 'Built-in synth';

export function SoundDrawer(props: SoundDrawerProps): React.ReactElement {
  const { host, trackId, onInstrumentChanged } = props;
  const [instruments, setInstruments] = useState<InstrumentDescriptor[] | null>(null);
  const [current, setCurrent] = useState<{ pluginId: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        // First what the track has: it is known while the list of plug-ins is still being made.
        const loaded = await host.getTrackInstrument(trackId);
        if (cancelled) return;
        setCurrent(loaded);
        const available = await host.getAvailableInstruments();
        if (!cancelled) setInstruments(available.filter((i) => !i.missing));
      } catch (err: unknown) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [host, trackId]);

  const selectInstrument = (inst: InstrumentDescriptor): void => {
    setBusyId(inst.pluginId);
    void (async () => {
      try {
        await host.setTrackInstrument(trackId, inst.pluginId);
        setCurrent(inst);
        onInstrumentChanged(inst.name);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    })();
  };

  return (
    <div style={styles.soundDrawer} data-testid="mix-assets-sound-drawer">
      <div style={styles.soundDrawerHeader}>
        <span style={{ color: palette.textDim }}>
          {current?.name ?? BUILT_IN_LABEL}
        </span>
        {/* Only a plug-in has a window of its own; the dice choose the built-in synth's sound. */}
        {current && (
          <button
            type="button"
            style={styles.iconButton}
            title="Open the instrument's own window to pick / tweak the sound"
            onClick={() => {
              host.showInstrumentEditor(trackId).catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
            }}
          >
            Edit sound
          </button>
        )}
      </div>
      {error && <div style={styles.errorBar}>{error}</div>}
      {instruments === null && !error && (
        <div style={{ color: palette.textFaint, padding: '4px 0' }}>Scanning instruments…</div>
      )}
      {instruments !== null && instruments.length === 0 && (
        <div style={{ color: palette.textFaint, padding: '4px 0' }}>
          No VST3/AU synths found — the built-in one is always there.
        </div>
      )}
      {instruments !== null && instruments.length > 0 && (
        <div style={styles.soundList}>
          {instruments.map((inst) => (
            <button
              key={inst.pluginId}
              type="button"
              style={{
                ...styles.soundItem,
                ...(inst.pluginId === current?.pluginId ? styles.iconButtonActive : {}),
                ...(busyId === inst.pluginId ? styles.iconButtonDisabled : {}),
              }}
              disabled={busyId !== null}
              title={`${inst.manufacturer} — ${inst.type}`}
              onClick={() => selectInstrument(inst)}
            >
              {inst.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

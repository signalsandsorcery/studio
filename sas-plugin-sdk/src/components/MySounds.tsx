/**
 * My sounds — the sounds a user saved from their tracks by name. They are the panel's own presets
 * (`getPluginPresets`), so each panel has its own and every project sees them.
 *
 * Two parts of the track drawer share one {@link useMySounds}: "Save sound as…" in its header, and the list at the top
 * of the Import tab. Both are absent on a host that keeps no presets (no `renamePluginPreset`).
 *
 * @since SDK 3.25.0
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { PluginHost, PluginPresetInfo, TrackSoundSnapshot } from '../types/plugin-sdk.types';

/** The category of the presets that hold a track's sound; a panel may keep presets of its own beside them. */
export const SAVED_SOUNDS_CATEGORY = 'Sounds';

/** How a panel gives a track's sound away and puts one on it. */
export interface MySoundsPort {
  /** The track's sound as its history keeps it, or null when it has none. */
  capture(): Promise<{ descriptor: unknown; instrument?: string } | null>;
  /** Put a sound on the track and into its history. Throws the reason when it can't. */
  apply(descriptor: unknown, label: string): Promise<void>;
}

/** A {@link MySoundsPort} from the panel's own two steps: a snapshot into its descriptor, and applying one. */
export function mySoundsPort(
  host: PluginHost,
  trackDbId: string,
  descriptorOf: (snap: TrackSoundSnapshot) => unknown,
  apply: MySoundsPort['apply'],
): MySoundsPort {
  return {
    capture: async () => {
      const snap = await host.getTrackSound?.(trackDbId);
      const descriptor = snap ? descriptorOf(snap) : null;
      if (!snap || descriptor === null || descriptor === undefined) return null;
      const instrument = snap.kind === 'preset' ? snap.instrument?.name : undefined;
      return { descriptor, ...(instrument ? { instrument } : {}) };
    },
    apply,
  };
}

const textOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface UseMySoundsResult {
  /** The saved sounds by name; null until they are read. */
  sounds: PluginPresetInfo[] | null;
  error: string | null;
  /** Keep the track's sound under `name`; 'taken' when that name is in use and `replace` is not set. */
  save(name: string, replace: boolean): Promise<'saved' | 'taken'>;
  apply(sound: PluginPresetInfo): Promise<void>;
  rename(sound: PluginPresetInfo, name: string): Promise<void>;
  remove(sound: PluginPresetInfo): Promise<void>;
}

/** Null when the panel or the host has no saved sounds. `shown`: the list is on screen, so it is read. */
export function useMySounds(
  host: PluginHost | undefined,
  port: MySoundsPort | undefined,
  shown: boolean,
): UseMySoundsResult | null {
  const [sounds, setSounds] = useState<PluginPresetInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const enabled = !!port && typeof host?.renamePluginPreset === 'function' && typeof host.getTrackSound === 'function';

  const read = useCallback(async (): Promise<PluginPresetInfo[]> => {
    const all = (await host?.getPluginPresets(SAVED_SOUNDS_CATEGORY)) ?? [];
    return all.filter((p) => p.data.descriptor !== undefined && p.data.descriptor !== null);
  }, [host]);
  const refresh = useCallback(async (): Promise<void> => {
    try {
      setSounds(await read());
      setError(null);
    } catch (err: unknown) {
      setError(textOf(err));
    }
  }, [read]);
  useEffect(() => {
    if (enabled && shown) void refresh();
  }, [enabled, shown, refresh]);

  if (!enabled || !port || !host) return null;
  return {
    sounds,
    error,
    save: async (name, replace) => {
      if (!replace && (await read()).some((p) => p.name === name)) return 'taken';
      const sound = await port.capture();
      if (!sound) throw new Error('This track has no sound to save yet.');
      await host.savePluginPreset({ name, category: SAVED_SOUNDS_CATEGORY, data: { ...sound } });
      await refresh();
      return 'saved';
    },
    apply: async (sound) => {
      try {
        await port.apply(sound.data.descriptor, sound.name);
      } catch (err: unknown) {
        const { instrument } = sound.data;
        throw new Error(typeof instrument === 'string' ? `${textOf(err)} This sound belongs to ${instrument}.` : textOf(err));
      }
    },
    rename: async (sound, name) => {
      await host.renamePluginPreset?.(sound.id, name);
      await refresh();
    },
    remove: async (sound) => {
      await host.deletePluginPreset(sound.id);
      await refresh();
    },
  };
}

const FIELD = 'sas-input flex-1 min-w-0 px-2 py-1 text-base sm:text-xs';
const SMALL = 'px-2 py-1 text-xs rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent transition-colors disabled:opacity-50';

/** A name field: Enter takes the name, Escape leaves. It keeps its keys from the app's own shortcuts. */
function NameField({ initial, label, action, busy, testId, onDone, onCancel, onEdit }: {
  initial: string;
  label: string;
  action: string;
  busy: boolean;
  testId: string;
  onDone: (name: string) => void;
  onCancel: () => void;
  onEdit?: () => void;
}): React.ReactElement {
  const [name, setName] = useState(initial);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const done = (): void => {
    if (name.trim() && !busy) onDone(name.trim());
  };
  return (
    <div className="flex items-center gap-1 min-w-0">
      <input
        ref={field}
        type="text"
        value={name}
        aria-label={label}
        placeholder={label}
        maxLength={120}
        className={FIELD}
        data-testid={`${testId}-name`}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
          setName(e.target.value);
          onEdit?.();
        }}
        onKeyDown={(e: React.KeyboardEvent) => {
          e.stopPropagation();
          // Enter that ends an input method's word is not yet the end of the name.
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            done();
          } else if (e.key === 'Escape') {
            onCancel();
          }
        }}
      />
      <button type="button" className={SMALL} disabled={busy || !name.trim()} onClick={done} data-testid={`${testId}-ok`}>
        {action}
      </button>
      <button type="button" className={SMALL} onClick={onCancel} data-testid={`${testId}-cancel`}>
        Cancel
      </button>
    </div>
  );
}

export interface SaveSoundAsProps {
  my: UseMySoundsResult;
  host: PluginHost;
  /** The name of the sound now, offered as the start of the new name. */
  currentName: string | null;
}

/** "Save sound as…": a name, Enter, and the sound is in My sounds. A name in use asks before it is replaced. */
export function SaveSoundAs({ my, host, currentName }: SaveSoundAsProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [taken, setTaken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  // The keyboard goes back to where it came from.
  useEffect(() => {
    if (wasOpen.current && !open) opener.current?.focus();
    wasOpen.current = open;
  }, [open]);
  const close = (): void => {
    setOpen(false);
    setTaken(null);
    setError(null);
  };
  const save = async (name: string, replace: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      if ((await my.save(name, replace)) === 'taken') {
        setTaken(name);
        return;
      }
      host.showToast('success', replace ? 'Sound replaced' : 'Sound saved', name);
      close();
    } catch (err: unknown) {
      setError(textOf(err));
    } finally {
      setBusy(false);
    }
  };
  if (!open) {
    return (
      <button
        ref={opener}
        type="button"
        className="self-start text-[10px] text-sas-muted hover:text-sas-accent transition-colors px-0.5"
        title="Keep this track's sound in My sounds, for every project"
        data-testid="sdk-save-sound"
        onClick={() => setOpen(true)}
      >
        Save sound as…
      </button>
    );
  }
  return (
    <div className="flex flex-col gap-1" data-testid="sdk-save-sound-form">
      <NameField
        initial={currentName ?? ''}
        label="Name of the sound"
        action="Save"
        busy={busy}
        testId="sdk-save-sound"
        onDone={(name) => void save(name, name === taken)}
        onCancel={close}
        onEdit={() => {
          setTaken(null);
          setError(null);
        }}
      />
      {taken !== null && (
        <span role="alert" className="flex items-center gap-2 text-[11px] text-amber-400" data-testid="sdk-save-sound-taken">
          <span className="truncate">“{taken}” is already saved. Replace it?</span>
          <button type="button" className={SMALL} disabled={busy} data-testid="sdk-save-sound-replace" onClick={() => void save(taken, true)}>
            Replace
          </button>
        </span>
      )}
      {error && <span role="alert" className="text-[11px] text-red-400" data-testid="sdk-save-sound-error">{error}</span>}
    </div>
  );
}

export interface MySoundsListProps {
  my: UseMySoundsResult;
  host: PluginHost;
  /** What the browser's search field holds. */
  query: string;
}

type Open = { id: string; mode: 'menu' | 'rename' | 'delete' };

/** The saved sounds by name. A click puts one on the track; a right click or "⋯" offers Rename and Delete. */
export function MySoundsList({ my, host, query }: MySoundsListProps): React.ReactElement {
  const [open, setOpen] = useState<Open | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (sound: PluginPresetInfo, failed: string, work: () => Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(sound.id);
    try {
      await work();
      setOpen(null);
    } catch (err: unknown) {
      host.showToast('error', failed, textOf(err));
    } finally {
      setBusy(null);
    }
  };
  const q = query.trim().toLowerCase();
  const all = my.sounds ?? [];
  const found = q ? all.filter((s) => s.name.toLowerCase().includes(q)) : all;
  return (
    <section aria-label="My sounds" className="flex flex-col gap-1" data-testid="sdk-my-sounds">
      <span className="text-[11px] font-medium text-sas-muted">My sounds</span>
      {my.error ? (
        <span role="alert" className="text-[11px] text-red-400" data-testid="sdk-my-sounds-error">{my.error}</span>
      ) : my.sounds === null ? (
        <span className="text-[11px] text-sas-muted/60">Loading…</span>
      ) : found.length === 0 ? (
        <span className="text-[11px] text-sas-muted/60" data-testid="sdk-my-sounds-empty">
          {all.length === 0 ? 'Nothing saved yet. “Save sound as…” keeps this track\'s sound here.' : 'No saved sound has that name.'}
        </span>
      ) : (
        <ul className="flex flex-col gap-1 max-h-[160px] overflow-y-auto">
          {found.map((sound) => {
            const here = open?.id === sound.id ? open.mode : null;
            return (
              <li
                key={sound.id}
                className="flex flex-col gap-1"
                data-testid="sdk-my-sound"
                onContextMenu={(e: React.MouseEvent) => {
                  e.preventDefault();
                  setOpen({ id: sound.id, mode: 'menu' });
                }}
              >
                {here === 'rename' ? (
                  <NameField
                    initial={sound.name}
                    label={`New name for ${sound.name}`}
                    action="Rename"
                    busy={busy !== null}
                    testId="sdk-my-sound-rename"
                    onCancel={() => setOpen(null)}
                    onDone={(name) => {
                      if (name === sound.name) setOpen(null);
                      else void run(sound, 'The sound was not renamed', () => my.rename(sound, name));
                    }}
                  />
                ) : (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className="flex-1 min-w-0 px-2 py-1.5 rounded-sm border border-sas-border bg-sas-panel-alt text-left text-xs text-sas-text hover:border-sas-accent hover:text-sas-accent transition-colors truncate disabled:opacity-50"
                      title={`Put “${sound.name}” on this track`}
                      disabled={busy !== null}
                      data-testid="sdk-my-sound-apply"
                      onClick={() => void run(sound, 'The sound was not applied', () => my.apply(sound))}
                    >
                      {sound.name}
                    </button>
                    <button
                      type="button"
                      className="flex-shrink-0 px-1.5 py-1 text-xs text-sas-muted hover:text-sas-accent"
                      aria-label={`More for ${sound.name}`}
                      aria-expanded={here !== null}
                      data-testid="sdk-my-sound-more"
                      onClick={() => setOpen(here ? null : { id: sound.id, mode: 'menu' })}
                    >
                      ⋯
                    </button>
                  </div>
                )}
                {here === 'menu' && (
                  <div className="flex gap-1 pl-2">
                    <button type="button" className={SMALL} data-testid="sdk-my-sound-menu-rename" onClick={() => setOpen({ id: sound.id, mode: 'rename' })}>
                      Rename
                    </button>
                    <button type="button" className={SMALL} data-testid="sdk-my-sound-menu-delete" onClick={() => setOpen({ id: sound.id, mode: 'delete' })}>
                      Delete
                    </button>
                  </div>
                )}
                {here === 'delete' && (
                  <div role="alert" className="flex items-center gap-2 pl-2 text-[11px] text-amber-400">
                    <span className="truncate">Delete “{sound.name}”? Tracks that use it keep their sound.</span>
                    <button type="button" className={SMALL} disabled={busy !== null} data-testid="sdk-my-sound-delete-ok" onClick={() => void run(sound, 'The sound was not deleted', () => my.remove(sound))}>
                      Delete
                    </button>
                    <button type="button" className={SMALL} data-testid="sdk-my-sound-delete-cancel" onClick={() => setOpen(null)}>
                      Cancel
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

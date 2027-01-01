/**
 * UnownedTracksSection (#585): the composer's "Other tracks", the active scene's tracks that no panel shows.
 *
 * The composer lists a track only inside the panel its owner names, and renders only enabled panels. A track with no
 * owner, or owned by a panel that is not installed (a retired built-in such as Synth V, an uninstalled external panel)
 * or is disabled, plays and is shown nowhere. This section lists them (`track_list_unowned`) with M, S, the panels'
 * fader and a two-step Delete, all through the existing tools (`dsl_track_mute` / `_solo` / `_volume` /
 * `dsl_track_delete`), so the undo and mutation-broadcast paths are the ones every panel uses.
 *
 * Document scope (#297, #367): every list reply names the project and the core open epoch it was read from. A reply
 * for an older scope (a project switch, a reopen or a Save As while it was in flight) is dropped; the delete
 * confirmation is keyed by scope and track and is cleared whenever the scope changes; and before any action the
 * section re-reads the list and acts only if the fresh reply has the same scope and still lists the track. Nothing
 * renders when there is nothing to show.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { VolumeSlider } from '@signalsandsorcery/plugin-sdk';

import { sliderStep } from '../services/slider-press';
import { AccordionSection } from './AccordionSection';
import type { UnownedReason, UnownedTrack, UnownedTrackList } from '../../shared/types/unowned-tracks';

/** What the section needs from the app (window.electronAPI by default; tests inject a fake). */
export interface UnownedTracksApi {
  execute: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  /** One tick of a track's volume slider (`track:setVolume`): one drag is one Undo step there, not one per tick. */
  setVolume?: (trackId: string, volume: number, undoStep?: string) => Promise<unknown>;
  /** Subscribe to domain events; returns the unsubscribe. */
  onDomainEvent?: (cb: (event: { type: string }) => void) => () => void;
}

export interface UnownedTracksSectionProps {
  activeSceneId: string | null;
  /** Changes when the open project changes (the list is re-read and every pending confirmation is dropped). */
  projectKey: string | null;
  isExpanded: boolean;
  onToggle: (sectionId: string) => void;
  api?: UnownedTracksApi;
}

export const UNOWNED_SECTION_ID = 'unowned-tracks';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

const REASONS: ReadonlySet<string> = new Set(['no_owner', 'not_installed', 'disabled']);

function isUnownedTrack(v: unknown): v is UnownedTrack {
  return (
    isRecord(v) &&
    typeof v.trackId === 'string' &&
    typeof v.name === 'string' &&
    typeof v.sceneId === 'string' &&
    (typeof v.ownerPluginId === 'string' || v.ownerPluginId === null) &&
    typeof v.reason === 'string' &&
    REASONS.has(v.reason) &&
    typeof v.muted === 'boolean' &&
    typeof v.soloed === 'boolean' &&
    typeof v.volume === 'number'
  );
}

/** The list of a `tools:execute` reply (`{success, result: OperationResult}`) or of an OperationResult, or null. */
export function parseUnownedList(reply: unknown): UnownedTrackList | null {
  const op = isRecord(reply) && isRecord(reply.result) ? reply.result : reply;
  if (!isRecord(op) || op.success !== true || !isRecord(op.changes)) return null;
  const c = op.changes;
  if (typeof c.projectId !== 'string' || !Array.isArray(c.tracks)) return null;
  return {
    projectId: c.projectId,
    openEpoch: typeof c.openEpoch === 'string' ? c.openEpoch : null,
    sceneId: typeof c.sceneId === 'string' ? c.sceneId : null,
    tracks: c.tracks.filter(isUnownedTrack),
  };
}

/** The document a list was read from: equal scopes mean the same open of the same project. */
export function scopeOf(list: Pick<UnownedTrackList, 'projectId' | 'openEpoch'>): string {
  return `${list.projectId}\u0000${list.openEpoch ?? ''}`;
}

/** "@signalsandsorcery/synthv-generator" → "synthv-generator": the owner as the user may recognise it. */
export function ownerLabel(t: Pick<UnownedTrack, 'ownerPluginId' | 'reason'>): string {
  const why: Record<UnownedReason, string> = { no_owner: 'no panel', not_installed: 'not installed', disabled: 'disabled' };
  if (t.ownerPluginId === null) return why.no_owner;
  const slash = t.ownerPluginId.lastIndexOf('/');
  return `${slash >= 0 ? t.ownerPluginId.slice(slash + 1) : t.ownerPluginId} · ${why[t.reason]}`;
}

function defaultApi(): UnownedTracksApi | null {
  const e = (window as unknown as {
    electronAPI?: {
      tools?: { execute?: (method: string, params?: Record<string, unknown>) => Promise<unknown> };
      trackControl?: { setVolume?: (params: { trackId: string; volume: number; undoStep?: string }) => Promise<unknown> };
      events?: { onDomainEvent?: (cb: (event: { type: string }) => void) => () => void };
    };
  }).electronAPI;
  const execute = e?.tools?.execute;
  if (typeof execute !== 'function') return null;
  const slider = e?.trackControl?.setVolume;
  return {
    execute: (m: string, p: Record<string, unknown>): Promise<unknown> => execute(m, p),
    ...(typeof slider === 'function' ? { setVolume: (trackId: string, volume: number, undoStep?: string): Promise<unknown> => slider({ trackId, volume, ...(undoStep === undefined ? {} : { undoStep }) }) } : {}),
    onDomainEvent: e?.events?.onDomainEvent,
  };
}

const REFRESH_DEBOUNCE_MS = 250;

export function UnownedTracksSection({
  activeSceneId,
  projectKey,
  isExpanded,
  onToggle,
  api,
}: UnownedTracksSectionProps): React.ReactElement | null {
  const [list, setList] = useState<UnownedTrackList | null>(null);
  /** `${scope}\u0000${trackId}` of the track whose Delete was clicked once, or null. */
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const bridge = useRef<UnownedTracksApi | null>(null);
  bridge.current = api ?? defaultApi();
  // What the newest request was for: a reply for anything else is dropped.
  const want = useRef<{ sceneId: string | null; projectKey: string | null; seq: number }>({ sceneId: activeSceneId, projectKey, seq: 0 });

  /** Reads the list for the current scene; returns it when it is still the newest read for that scene, else null. */
  const read = useCallback(async (): Promise<UnownedTrackList | null> => {
    const b = bridge.current;
    const target = { ...want.current, seq: want.current.seq + 1 };
    want.current = target;
    if (!b || !target.sceneId) return null;
    let parsed: UnownedTrackList | null = null;
    try {
      parsed = parseUnownedList(await b.execute('track_list_unowned', { sceneId: target.sceneId }));
    } catch {
      parsed = null;
    }
    const cur = want.current;
    if (cur.seq !== target.seq || cur.sceneId !== target.sceneId || cur.projectKey !== target.projectKey) return null;
    if (parsed && parsed.sceneId !== target.sceneId) return null;
    return parsed;
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    const fresh = await read();
    if (want.current.sceneId === null) {
      setList(null);
      return;
    }
    if (fresh === null) return; // superseded (or unreadable): the newer read decides
    setList((prev: UnownedTrackList | null) => {
      if (!prev || scopeOf(prev) !== scopeOf(fresh)) setConfirmDelete(null);
      return fresh;
    });
  }, [read]);

  // A scene or project change: forget the old list and any pending confirmation at once, then read.
  useEffect(() => {
    want.current = { sceneId: activeSceneId, projectKey, seq: want.current.seq };
    setList(null);
    setConfirmDelete(null);
    void refresh();
  }, [refresh, activeSceneId, projectKey]);

  useEffect(() => {
    const subscribe = bridge.current?.onDomainEvent;
    if (typeof subscribe !== 'function') return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribe((event: { type: string }) => {
      // `plugin:`: a panel was switched off or on, removed or installed.
      if (!/^(track|project|scene|plugin):/.test(event.type)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void refresh(), REFRESH_DEBOUNCE_MS);
    });
    return (): void => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [refresh]);

  /**
   * Acts on a row only while it still names the open document: a fresh read must have the row's scope and still list
   * the track. Otherwise nothing is sent and the section shows the fresh state.
   */
  const act = useCallback(
    async (row: UnownedTrack, scope: string, method: string, params: Record<string, unknown>): Promise<void> => {
      // Before the read below: the value belongs to the press that made it.
      const step = method === 'dsl_track_volume' ? sliderStep(`track-volume\u0000${row.trackId}`) : undefined;
      const fresh = await read();
      if (!fresh || scopeOf(fresh) !== scope || !fresh.tracks.some((t: UnownedTrack) => t.trackId === row.trackId)) {
        setConfirmDelete(null);
        await refresh();
        return;
      }
      try {
        const b = bridge.current;
        if (method === 'dsl_track_volume' && b?.setVolume) await b.setVolume(row.trackId, params.volume as number, ...(step === undefined ? [] : [step]));
        else await b?.execute(method, { trackId: row.trackId, ...params });
      } finally {
        await refresh();
      }
    },
    [read, refresh]
  );

  if (!list || list.tracks.length === 0) return null;
  const scope = scopeOf(list);

  const del = (t: UnownedTrack): void => {
    const key = `${scope}\u0000${t.trackId}`;
    if (confirmDelete !== key) {
      setConfirmDelete(key);
      return;
    }
    setConfirmDelete(null);
    void act(t, scope, 'dsl_track_delete', {});
  };

  return (
    <AccordionSection
      id={UNOWNED_SECTION_ID}
      title="Other tracks"
      isExpanded={isExpanded}
      onToggle={onToggle}
      subtitle={`${list.tracks.length} track${list.tracks.length === 1 ? '' : 's'} no panel shows`}
      testId="unowned-tracks-section"
    >
      <div className="m-2 flex flex-col gap-1" data-testid="unowned-tracks-list">
        <p className="text-xs text-sas-muted">
          These tracks belong to no panel, or to one that is not installed or is disabled. They still play: mute, solo,
          level or delete them here.
        </p>
        {list.tracks.map((t: UnownedTrack) => {
          const key = t.trackId;
          const btn = (on: boolean): string =>
            `w-6 h-6 text-xs rounded-sm border ${on ? 'bg-sas-accent border-sas-accent text-sas-bg' : 'border-sas-border text-sas-muted hover:text-sas-accent'}`;
          const confirming = confirmDelete === `${scope}\u0000${t.trackId}`;
          return (
            <div key={key} className="flex items-center gap-2 rounded-sm bg-sas-panel-alt px-2 py-1" data-testid={`unowned-track-${key}`}>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-sas-text">{t.name}</div>
                <div className="truncate text-[10px] text-sas-muted">{ownerLabel(t)}</div>
              </div>
              <button
                type="button"
                className={btn(t.muted)}
                aria-pressed={t.muted}
                title={t.muted ? 'Unmute' : 'Mute'}
                aria-label={t.muted ? 'Unmute' : 'Mute'}
                data-testid={`unowned-mute-${key}`}
                onClick={(): void => void act(t, scope, 'dsl_track_mute', { mute: !t.muted })}
              >
                M
              </button>
              <button
                type="button"
                className={btn(t.soloed)}
                aria-pressed={t.soloed}
                title={t.soloed ? 'Unsolo' : 'Solo'}
                aria-label={t.soloed ? 'Unsolo' : 'Solo'}
                data-testid={`unowned-solo-${key}`}
                onClick={(): void => void act(t, scope, 'dsl_track_solo', { solo: !t.soloed })}
              >
                S
              </button>
              <div className="w-28" data-testid={`unowned-volume-${key}`}>
                <VolumeSlider value={t.volume} onChange={(v: number): void => void act(t, scope, 'dsl_track_volume', { volume: v })} />
              </div>
              <button
                type="button"
                className="text-xs rounded-sm border border-sas-danger/40 px-2 py-0.5 text-sas-danger hover:text-sas-text"
                data-testid={`unowned-delete-${key}`}
                onClick={(): void => del(t)}
              >
                {confirming ? 'Confirm' : 'Delete'}
              </button>
            </div>
          );
        })}
      </div>
    </AccordionSection>
  );
}

export default UnownedTracksSection;

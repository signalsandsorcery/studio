/**
 * Prompt2AudioPanel — Lyria 4 prompt-to-audio UI for Web Lab & Desktop Lab.
 * Uses ONLY PluginHost and @signalsandsorcery/plugin-sdk components.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import type {
  PluginAudioUsageInfo,
  PluginTrackHandle,
  PluginTrackRuntimeState,
  PluginUIProps,
} from '@signalsandsorcery/plugin-sdk';
import {
  PanSlider,
  SorceryProgressBar,
  StopGeneratingButton,
  TrackExternalFxSection,
  TrackMeterStrip,
  VolumeSlider,
  useAnySolo,
  useGenerationStops,
  useTrackLevels,
} from '@signalsandsorcery/plugin-sdk';

type GenerationMode = 'song' | 'clip';

interface PromptAudioMeta {
  prompt: string;
  generation: GenerationMode;
  instrumental: boolean;
  negativePrompt?: string;
  songPlan?: string | null;
  durationSeconds?: number;
  model?: string | null;
  fittedToScene?: boolean;
  fitWarning?: string | null;
}

interface AudioTrackRow {
  handle: PluginTrackHandle;
  runtime: PluginTrackRuntimeState;
  meta: PromptAudioMeta;
}

function defaultRuntime(id: string): PluginTrackRuntimeState {
  return {
    id,
    muted: false,
    solo: false,
    volume: 0.85,
    pan: 0,
  };
}

function trackMetaKey(dbId: string): string {
  return `prompt2audio:${dbId}`;
}

function parseMeta(raw: unknown): PromptAudioMeta {
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    return {
      prompt: typeof o.prompt === 'string' ? o.prompt : '',
      generation: o.generation === 'clip' ? 'clip' : 'song',
      instrumental: o.instrumental !== false,
      ...(typeof o.negativePrompt === 'string' && o.negativePrompt ? { negativePrompt: o.negativePrompt } : {}),
      ...(typeof o.songPlan === 'string' && o.songPlan ? { songPlan: o.songPlan } : {}),
      ...(typeof o.durationSeconds === 'number' && Number.isFinite(o.durationSeconds)
        ? { durationSeconds: o.durationSeconds }
        : {}),
      ...(typeof o.model === 'string' && o.model ? { model: o.model } : {}),
      ...(o.fittedToScene === true ? { fittedToScene: true } : {}),
      ...(typeof o.fitWarning === 'string' && o.fitWarning ? { fitWarning: o.fitWarning } : {}),
    };
  }
  return { prompt: '', generation: 'song', instrumental: true };
}

function formatDuration(seconds: number | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function shortTrackName(prompt: string, mode: GenerationMode): string {
  const cleaned = prompt.trim().replace(/\s+/g, ' ');
  if (!cleaned) return mode === 'song' ? 'Lyria 4 Song' : 'Audio Clip';
  return cleaned.length > 28 ? `${cleaned.slice(0, 27)}…` : cleaned;
}

export function Prompt2AudioPanel({
  host,
  activeSceneId,
  isAuthenticated,
  isConnected,
  onHeaderContent,
  onLoading,
  sceneContext,
  isExpanded,
}: PluginUIProps): React.ReactElement {
  const supportsMeters = typeof host.getTrackLevels === 'function';
  const trackLevels = useTrackLevels(host, isExpanded);
  const anySolo = useAnySolo(host);
  const stops = useGenerationStops(host);
  const activeStopSlotRef = useRef<string | null>(null);

  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<GenerationMode>('song');
  const [instrumental, setInstrumental] = useState(true);
  const [fitToScene, setFitToScene] = useState(true);
  const [usageInfo, setUsageInfo] = useState<PluginAudioUsageInfo | null>(null);
  const [negativePrompt, setNegativePrompt] = useState('');
  const [rows, setRows] = useState<AudioTrackRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedPlanId, setExpandedPlanId] = useState<string | null>(null);

  const canFitToScene = sceneContext
    ? sceneContext.bars === 2 || sceneContext.bars === 4 || sceneContext.bars === 8 || sceneContext.bars === 16
    : false;

  const loadTracks = useCallback(async (): Promise<void> => {
    if (!activeSceneId) {
      setRows([]);
      return;
    }
    setLoading(true);
    try {
      await host.adoptSceneTracks();
      const handles = await host.getPluginTracks();
      const sceneData = ((await host.getAllSceneData(activeSceneId)) ?? {}) as Record<string, unknown>;
      const next: AudioTrackRow[] = [];
      for (const handle of handles) {
        let runtime = defaultRuntime(handle.id);
        try {
          const info = await host.getTrackInfo(handle.id);
          runtime = {
            id: handle.id,
            muted: info.muted,
            solo: info.soloed,
            volume: info.volume,
            pan: info.pan,
          };
        } catch {
          runtime = defaultRuntime(handle.id);
        }
        next.push({
          handle,
          runtime,
          meta: parseMeta(sceneData[trackMetaKey(handle.dbId)]),
        });
      }
      setRows(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load audio tracks.');
    } finally {
      setLoading(false);
    }
  }, [activeSceneId, host]);

  useEffect(() => {
    void loadTracks();
  }, [loadTracks]);

  // Undo, Redo and a tool change the tracks from outside the panel.
  useEffect(() => host.onAfterAgentMutation?.(() => void loadTracks()), [host, loadTracks]);

  useEffect(() => {
    if (typeof host.onTrackStateChange !== 'function') return;
    return host.onTrackStateChange((trackId, state) => {
      setRows((prev) =>
        prev.map((row) => (row.handle.id === trackId ? { ...row, runtime: state } : row)),
      );
    });
  }, [host]);

  useEffect(() => {
    onLoading?.(loading || isGenerating);
  }, [loading, isGenerating, onLoading]);

  useEffect(() => {
    if (!onHeaderContent) return;
    if (rows.length === 0) {
      onHeaderContent(null);
      return;
    }
    onHeaderContent(
      <span className="text-[10px] font-mono text-sas-muted">
        {rows.length} {rows.length === 1 ? 'track' : 'tracks'}
      </span>,
    );
  }, [onHeaderContent, rows.length]);

  const runGeneration = useCallback(
    async (opts: {
      promptText: string;
      genMode: GenerationMode;
      isInstrumental: boolean;
      negPrompt: string;
      shouldFitToScene?: boolean;
      existing?: AudioTrackRow;
    }): Promise<void> => {
      const cleanPrompt = opts.promptText.trim();
      if (!cleanPrompt || !activeSceneId) return;
      if (!isAuthenticated) {
        setError('Sign in to generate audio with Lyria 4.');
        return;
      }
      setError(null);
      setIsGenerating(true);
      const stopSlot = opts.existing?.handle.dbId ?? 'prompt2audio-new';
      activeStopSlotRef.current = stopSlot;
      const run = stops.begin(stopSlot, opts.existing ? 'track' : 'panel');
      try {
        const result = await run.host.generateAudioTexture({
          prompt: cleanPrompt,
          generation: opts.genMode,
          instrumental: opts.genMode === 'song' ? opts.isInstrumental : undefined,
          negativePrompt: opts.negPrompt.trim() || undefined,
          ...(opts.genMode === 'clip' ? { fitToScene: Boolean(opts.shouldFitToScene && canFitToScene) } : {}),
        });
        if (run.stopAsked()) return;
        if (result.audioUsageInfo) {
          setUsageInfo(result.audioUsageInfo);
        }

        let handle = opts.existing?.handle;
        if (!handle) {
          handle = await run.host.createTrack({
            name: shortTrackName(cleanPrompt, opts.genMode),
          });
        }
        await run.host.writeAudioClip(handle.id, result.filePath);

        const nextMeta: PromptAudioMeta = {
          prompt: cleanPrompt,
          generation: result.generation ?? opts.genMode,
          instrumental: opts.isInstrumental,
          ...(opts.negPrompt.trim() ? { negativePrompt: opts.negPrompt.trim() } : {}),
          ...(result.songPlan ? { songPlan: result.songPlan } : {}),
          ...(typeof result.durationSeconds === 'number' ? { durationSeconds: result.durationSeconds } : {}),
          ...(result.model ? { model: result.model } : {}),
          ...(result.fittedToScene ? { fittedToScene: true } : {}),
          ...(result.fitWarning ? { fitWarning: result.fitWarning } : {}),
        };
        await host.setSceneData(activeSceneId, trackMetaKey(handle.dbId), nextMeta);
        if (result.songPlan) {
          setExpandedPlanId(handle.dbId);
        }
        if (!opts.existing) {
          setPrompt('');
        }
        await loadTracks();
      } catch (err) {
        if (!run.wasStopped(err)) {
          const message = err instanceof Error ? err.message : 'Audio generation failed.';
          setError(message);
        }
      } finally {
        run.end();
        if (activeStopSlotRef.current === stopSlot) {
          activeStopSlotRef.current = null;
        }
        setIsGenerating(false);
      }
    },
    [activeSceneId, canFitToScene, host, isAuthenticated, loadTracks, stops],
  );

  const handleMute = async (row: AudioTrackRow): Promise<void> => {
    const nextMuted = !row.runtime.muted;
    setRows((prev) => prev.map((r) => (r.handle.id === row.handle.id ? { ...r, runtime: { ...r.runtime, muted: nextMuted } } : r)));
    await host.setTrackMute(row.handle.id, nextMuted);
  };

  const handleSolo = async (row: AudioTrackRow): Promise<void> => {
    const nextSolo = !row.runtime.solo;
    setRows((prev) => prev.map((r) => (r.handle.id === row.handle.id ? { ...r, runtime: { ...r.runtime, solo: nextSolo } } : r)));
    await host.setTrackSolo(row.handle.id, nextSolo);
  };

  const handleVolume = async (row: AudioTrackRow, volume: number): Promise<void> => {
    setRows((prev) => prev.map((r) => (r.handle.id === row.handle.id ? { ...r, runtime: { ...r.runtime, volume } } : r)));
    await host.setTrackVolume(row.handle.id, volume);
  };

  const handlePan = async (row: AudioTrackRow, pan: number): Promise<void> => {
    setRows((prev) => prev.map((r) => (r.handle.id === row.handle.id ? { ...r, runtime: { ...r.runtime, pan } } : r)));
    await host.setTrackPan(row.handle.id, pan);
  };

  const handleDelete = async (row: AudioTrackRow): Promise<void> => {
    const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
    await edit.deleteTrack(row.handle.id);
    if (activeSceneId) {
      await edit.deleteSceneData(activeSceneId, trackMetaKey(row.handle.dbId)).catch(() => undefined);
    }
    setRows((prev) => prev.filter((r) => r.handle.id !== row.handle.id));
  };

  const canGenerate = Boolean(isAuthenticated && isConnected && activeSceneId && prompt.trim() && !isGenerating);
  const keyLabel = sceneContext?.key ? `${sceneContext.key.tonic} ${sceneContext.key.mode}` : null;
  const chordCount = sceneContext?.chords?.length ?? 0;
  const sceneSummary = sceneContext
    ? [
        keyLabel,
        `${sceneContext.bpm} BPM`,
        '4/4',
        `${sceneContext.bars} ${sceneContext.bars === 1 ? 'bar' : 'bars'}`,
        chordCount > 0 ? `${chordCount} ${chordCount === 1 ? 'chord' : 'chords'}` : null,
      ].filter(Boolean).join(' · ')
    : null;
  const usageSummary = usageInfo
    ? [
        `${usageInfo.dailyRemaining}/${usageInfo.dailyLimit} audio left today`,
        typeof usageInfo.dailySongLimit === 'number' && typeof usageInfo.dailySongsUsed === 'number'
          ? `${Math.max(0, usageInfo.dailySongLimit - usageInfo.dailySongsUsed)}/${usageInfo.dailySongLimit} Lyria 4 songs left`
          : null,
      ].filter(Boolean).join(' · ')
    : null;

  return (
    <div className="p-2.5 flex flex-col gap-2.5 text-sas-text" data-testid="prompt2audio-panel">
      {/* Mode toggle + quota */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-sm border border-sas-border overflow-hidden text-[10px] font-mono">
          <button
            type="button"
            data-testid="prompt2audio-mode-song"
            onClick={() => setMode('song')}
            className={`min-h-[36px] sm:min-h-0 px-2.5 py-1 transition-colors ${
              mode === 'song' ? 'bg-sas-accent text-sas-bg font-semibold' : 'bg-sas-panel text-sas-muted hover:text-sas-text'
            }`}
          >
            Lyria 4 Song
          </button>
          <button
            type="button"
            data-testid="prompt2audio-mode-clip"
            onClick={() => setMode('clip')}
            className={`min-h-[36px] sm:min-h-0 px-2.5 py-1 border-l border-sas-border transition-colors ${
              mode === 'clip' ? 'bg-sas-accent text-sas-bg font-semibold' : 'bg-sas-panel text-sas-muted hover:text-sas-text'
            }`}
          >
            Quick Clip (30s)
          </button>
        </div>
        {usageSummary && (
          <span
            data-testid="prompt2audio-usage"
            className="text-[10px] font-mono text-sas-muted"
          >
            {usageSummary}
          </span>
        )}
      </div>

      {/* Prompt input */}
      <textarea
        data-testid="prompt2audio-prompt"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        placeholder={
          mode === 'song'
            ? 'Describe the song: instruments, mood, groove, arrangement…'
            : 'Describe a 30s audio texture, loop, or atmosphere…'
        }
        rows={2}
        maxLength={1000}
        className="w-full rounded-sm bg-sas-bg border border-sas-border px-2.5 py-2 text-xs text-sas-text placeholder:text-sas-muted focus:outline-none focus:border-sas-accent resize-y"
      />

      {sceneSummary && (
        <div
          data-testid="prompt2audio-scene-context"
          className="inline-flex self-start items-center rounded-sm border border-sas-border bg-sas-bg/60 px-2 py-0.5 text-[10px] font-mono text-sas-muted"
        >
          {sceneSummary}
        </div>
      )}

      {/* Options */}
      <div className="flex flex-wrap items-center gap-3 text-[11px]">
        {mode === 'song' ? (
          <label className="inline-flex items-center gap-1.5 text-sas-muted cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="prompt2audio-instrumental"
              checked={instrumental}
              onChange={(e) => setInstrumental(e.target.checked)}
              className="accent-sas-accent"
            />
            Instrumental
          </label>
        ) : (
          <label
            className={`inline-flex items-center gap-1.5 select-none ${
              canFitToScene ? 'text-sas-muted cursor-pointer' : 'text-sas-muted/60 cursor-not-allowed'
            }`}
            title={canFitToScene ? 'Time-stretch and trim the clip to exact scene bars' : 'Scene must be 4/4 with 2, 4, 8, or 16 bars'}
          >
            <input
              type="checkbox"
              data-testid="prompt2audio-fit-to-scene"
              checked={fitToScene && canFitToScene}
              disabled={!canFitToScene}
              onChange={(e) => setFitToScene(e.target.checked)}
              className="accent-sas-accent"
            />
            Fit to scene bars
          </label>
        )}
        <input
          type="text"
          data-testid="prompt2audio-negative"
          value={negativePrompt}
          onChange={(e) => setNegativePrompt(e.target.value)}
          placeholder="Avoid (optional)…"
          maxLength={500}
          className="flex-1 min-w-[140px] rounded-sm bg-sas-bg border border-sas-border px-2 py-1 text-[11px] text-sas-text placeholder:text-sas-muted focus:outline-none focus:border-sas-accent"
        />
        <button
          type="button"
          data-testid="prompt2audio-generate"
          disabled={!canGenerate}
          onClick={() =>
            void runGeneration({
              promptText: prompt,
              genMode: mode,
              isInstrumental: instrumental,
              negPrompt: negativePrompt,
              shouldFitToScene: fitToScene,
            })
          }
          className="min-h-[36px] sm:min-h-0 px-3 py-1.5 rounded-sm bg-sas-accent text-sas-bg font-mono text-[11px] font-semibold disabled:opacity-40 disabled:cursor-not-allowed hover:brightness-110 transition"
        >
          {isGenerating ? 'Generating…' : 'Generate Audio'}
        </button>
      </div>

      {!isAuthenticated && (
        <p className="text-[11px] text-sas-brass font-mono" data-testid="prompt2audio-auth-hint">
          Sign in to generate audio with Lyria 4.
        </p>
      )}

      {isGenerating && (
        <div className="flex flex-col gap-1.5">
          <SorceryProgressBar
            isLoading={isGenerating}
            statusText={mode === 'song' ? 'Generating Lyria 4 song (typically 30–90s)…' : 'Generating 30s audio clip…'}
            estimatedDurationMs={mode === 'song' ? 60_000 : 20_000}
          />
          <div>
            <StopGeneratingButton
              onStop={() => {
                if (activeStopSlotRef.current) stops.stop(activeStopSlotRef.current);
              }}
            />
          </div>
        </div>
      )}

      {error && (
        <div className="text-[11px] text-sas-danger bg-sas-danger/10 border border-sas-danger/30 rounded-sm px-2.5 py-1.5" role="alert">
          {error}
        </div>
      )}

      {/* Track rows */}
      {rows.length > 0 && (
        <div className="flex flex-col gap-2 pt-1 border-t border-sas-border">
          {rows.map((row) => {
            const dimmed = anySolo && !row.runtime.solo;
            const planOpen = expandedPlanId === row.handle.dbId;
            return (
              <div
                key={row.handle.id}
                data-testid={`prompt2audio-track-${row.handle.dbId}`}
                className={`rounded-sm border border-sas-border bg-sas-panel-alt p-2 flex flex-col gap-1.5 ${dimmed ? 'opacity-50' : ''}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex items-center gap-1.5">
                    <span className="text-xs font-mono text-sas-text truncate">{row.handle.name}</span>
                    <span className="text-[9px] font-mono uppercase px-1 py-0.5 rounded-sm border border-sas-border text-sas-muted">
                      {row.meta.generation === 'song' ? 'Lyria 4' : 'Clip'}
                    </span>
                    {row.meta.fittedToScene && (
                      <span
                        data-testid={`prompt2audio-fitted-${row.handle.dbId}`}
                        className="text-[9px] font-mono uppercase px-1 py-0.5 rounded-sm border border-sas-jade/40 text-sas-jade bg-sas-jade/10"
                      >
                        Fitted
                      </span>
                    )}
                    {row.meta.durationSeconds ? (
                      <span className="text-[10px] font-mono text-sas-muted">
                        {formatDuration(row.meta.durationSeconds)}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleMute(row)}
                      aria-label={`Mute ${row.handle.name}`}
                      className={`min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-1.5 py-0.5 text-[10px] font-mono rounded-sm border ${
                        row.runtime.muted ? 'bg-sas-brass/20 text-sas-brass border-sas-brass/40' : 'border-sas-border text-sas-muted hover:text-sas-text'
                      }`}
                    >
                      M
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSolo(row)}
                      aria-label={`Solo ${row.handle.name}`}
                      className={`min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-1.5 py-0.5 text-[10px] font-mono rounded-sm border ${
                        row.runtime.solo ? 'bg-sas-accent/20 text-sas-accent border-sas-accent/50' : 'border-sas-border text-sas-muted hover:text-sas-text'
                      }`}
                    >
                      S
                    </button>
                    {row.meta.prompt && (
                      <button
                        type="button"
                        disabled={!isAuthenticated || !isConnected || isGenerating}
                        onClick={() =>
                          void runGeneration({
                            promptText: row.meta.prompt,
                            genMode: row.meta.generation,
                            isInstrumental: row.meta.instrumental,
                            negPrompt: row.meta.negativePrompt ?? '',
                            shouldFitToScene: row.meta.generation === 'clip' ? fitToScene : false,
                            existing: row,
                          })
                        }
                        title="Regenerate this track"
                        aria-label={`Regenerate ${row.handle.name}`}
                        className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-1.5 py-0.5 text-[10px] font-mono rounded-sm border border-sas-border text-sas-muted hover:text-sas-text disabled:opacity-40"
                      >
                        ↻
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleDelete(row)}
                      title="Delete track"
                      aria-label={`Delete ${row.handle.name}`}
                      className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-1.5 py-0.5 text-[10px] font-mono rounded-sm border border-sas-border text-sas-muted hover:text-sas-danger"
                    >
                      ×
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <VolumeSlider
                    value={row.runtime.volume}
                    onChange={(v) => void handleVolume(row, v)}
                    className="flex-1"
                  />
                  <PanSlider
                    value={row.runtime.pan}
                    onChange={(p) => void handlePan(row, p)}
                    className="w-24"
                  />
                  {supportsMeters && trackLevels && (
                    <TrackMeterStrip levels={trackLevels} trackId={row.handle.id} />
                  )}
                </div>

                {row.meta.prompt && (
                  <p className="text-[10px] text-sas-muted truncate" title={row.meta.prompt}>
                    {row.meta.prompt}
                  </p>
                )}

                {row.meta.fitWarning && (
                  <p
                    data-testid={`prompt2audio-fit-warning-${row.handle.dbId}`}
                    className="text-[10px] font-mono text-sas-brass"
                  >
                    {row.meta.fitWarning}
                  </p>
                )}

                {row.meta.songPlan && (
                  <div>
                    <button
                      type="button"
                      data-testid={`prompt2audio-plan-toggle-${row.handle.dbId}`}
                      onClick={() => setExpandedPlanId(planOpen ? null : row.handle.dbId)}
                      className="text-[10px] font-mono text-sas-accent hover:underline"
                    >
                      {planOpen ? 'Hide Song Plan ▴' : 'Show Song Plan ▾'}
                    </button>
                    {planOpen && (
                      <pre
                        data-testid={`prompt2audio-plan-${row.handle.dbId}`}
                        className="mt-1 p-2 rounded-sm bg-sas-bg border border-sas-border text-[10px] font-mono text-sas-muted whitespace-pre-wrap max-h-40 overflow-y-auto"
                      >
                        {row.meta.songPlan}
                      </pre>
                    )}
                  </div>
                )}

                <TrackExternalFxSection host={host} trackId={row.handle.id} />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

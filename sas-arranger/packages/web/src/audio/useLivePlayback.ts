/**
 * Live playback for the page (S-198): the arrangement on this device —
 * edits included the moment they're made — through the LiveEngine. The
 * AudioContext is made at the stems' rate (48 kHz unless the gateway says
 * otherwise) while suspended, so stems decode and peaks draw before anything
 * plays; Play resumes it inside the tap (iOS unlocks audio only there). A
 * hidden page (background, screen lock) stops playback and says so. On
 * iPhone the ring / silent switch mutes web audio: a calm note says so once.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ArrangementContract, ArrangementDoc, SceneCatalog, TrackId } from '@signalsandsorcery/arranger-contract';
import type { LanePeaks, StemPeaks } from '@signalsandsorcery/arranger-ui';

import type { PlaybackPositionStore } from '../lib/playbackPosition';
import { LiveEngine, type AudioContextLike, type LiveState } from './engine';
import { peaksOf } from './peaks';
import { livePlan } from './plan';
import { StemCache, type StemSources } from './stemCache';

export interface LivePlayback {
  /** Web Audio works here and the stems are known. */
  available: boolean;
  state: LiveState;
  playing: boolean;
  /** From a tap. */
  toggle(): void;
  seek(beat: number): void;
  peaks: LanePeaks | null;
  /** Something to tell the listener (the silent switch, a lock), or null. */
  note: string | null;
  dismissNote(): void;
}

export interface LivePlaybackInput {
  enabled: boolean;
  doc: ArrangementDoc | null;
  catalog: SceneCatalog;
  bpm: number;
  /** The synced head's stem refs (content hashes). */
  stemRefs: ArrangementContract['stem_refs'] | null | undefined;
  /** The synced head's mix (push gain and pan per stem). */
  mix?: Pick<ArrangementContract['mix'], 'stem_gain_db' | 'stem_pan'> | null;
  /** The presigned stems (useStemUrls), or a test's own. */
  sources: StemSources | null;
  composerSilenced?: Iterable<TrackId>;
  /** The ruler loop in beats (only an enabled one loops). */
  loop: { startBeat: number; endBeat: number; enabled: boolean } | null;
  positionStore: PlaybackPositionStore;
  /** The engine as it's made (null when dropped) — for the e2e harness's checks. */
  onEngine?: (engine: LiveEngine | null) => void;
  /** Injected in tests / the e2e harness. */
  createContext?: (sampleRate: number) => AudioContextLike & { decodeAudioData(bytes: ArrayBuffer): Promise<AudioBuffer> };
}

const isIOS = (): boolean => typeof navigator !== 'undefined' && (/iPhone|iPod|iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const SILENT_SWITCH_NOTE = 'On iPhone, the ring/silent switch mutes web audio — if you hear nothing, flip it.';

/** The stems' rate: what the sidecars report, else 48 kHz (the desktop renders at it). */
function rateOf(sources: StemSources | null): number {
  const rates = Object.values(sources?.sidecars?.sample_rates ?? {});
  if (rates.length === 0) return 48000;
  const counts = new Map<number, number>();
  for (const r of rates) counts.set(r, (counts.get(r) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

export function useLivePlayback(input: LivePlaybackInput): LivePlayback {
  const [state, setState] = useState<LiveState>('idle');
  const [peaks, setPeaks] = useState<LanePeaks | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const engineRef = useRef<LiveEngine | null>(null);
  const [engine, setEngine] = useState<LiveEngine | null>(null);
  const cacheRef = useRef<StemCache | null>(null);
  const toldSilentSwitch = useRef(false);
  const latest = useRef(input);
  latest.current = input;
  const sampleRate = rateOf(input.sources);
  const supported = typeof window !== 'undefined' && (typeof window.AudioContext === 'function' || !!input.createContext);

  // One engine per page (and rate), made once the stems are known.
  useEffect(() => {
    if (!input.enabled || !supported || !input.sources) return;
    let context: (AudioContextLike & { decodeAudioData(bytes: ArrayBuffer): Promise<AudioBuffer>; close?(): Promise<void> }) | null = null;
    try {
      context = input.createContext ? input.createContext(sampleRate) : (new AudioContext({ sampleRate, latencyHint: 'playback' }) as unknown as typeof context);
    } catch {
      return;
    }
    if (!context) return;
    const ctx = context;
    const cache = new StemCache({
      sampleRate: ctx.sampleRate,
      fetchBytes: async (url) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.arrayBuffer();
      },
      decode: (bytes) => ctx.decodeAudioData(bytes),
    });
    cacheRef.current = cache;
    const engine = new LiveEngine({
      context: ctx,
      stems: cache,
      onPosition: (frame) => latest.current.positionStore.set(frame / ctx.sampleRate),
      onState: setState,
      onStem: (hash, buffer) => {
        const plan = planRef.current;
        if (!plan) return;
        const tracks = plan.geometry.layers.filter((l) => plan.hashOf[l.stemRef] === hash && l.trackId).map((l) => l.trackId!);
        if (tracks.length === 0) return;
        const p: StemPeaks = peaksOf(buffer);
        setPeaks((prev) => {
          const next: Partial<Record<TrackId, StemPeaks>> = { ...(prev ?? {}) };
          for (const t of tracks) if (!next[t]) next[t] = p;
          return next;
        });
      },
    });
    engineRef.current = engine;
    cache.setSources(input.sources);
    setEngine(engine);
    latest.current.onEngine?.(engine);
    setState('idle');
    return () => {
      engine.dispose();
      engineRef.current = null;
      cacheRef.current = null;
      setEngine(null);
      latest.current.onEngine?.(null);
      void ctx.close?.();
    };
  }, [input.enabled, supported, !!input.sources, sampleRate]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fresh presigned urls whenever they're refetched.
  useEffect(() => {
    if (input.sources) cacheRef.current?.setSources(input.sources);
  }, [input.sources, engine]);

  // The plan: this device's doc, now (an edit replans; M / S just moves gains).
  const composerKey = [...(input.composerSilenced ?? [])].sort().join(',');
  const plan = useMemo(() => {
    if (!input.enabled || !input.doc) return null;
    try {
      return livePlan(input.doc, input.catalog, { bpm: input.bpm, sampleRate, stemRefs: input.stemRefs, mix: input.mix, composerSilenced: input.composerSilenced });
    } catch {
      return null;
    }
  }, [input.enabled, input.doc, input.catalog, input.bpm, sampleRate, input.stemRefs, input.mix, composerKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const planRef = useRef(plan);
  planRef.current = plan;
  useEffect(() => {
    if (plan) engine?.setPlan(plan);
  }, [plan, engine]);

  // The ruler loop, in frames.
  const loop = input.loop;
  useEffect(() => {
    const fpb = (sampleRate * 60) / input.bpm;
    engine?.setLoop(loop?.enabled ? { start: Math.round(loop.startBeat * fpb), end: Math.round(loop.endBeat * fpb) } : null);
  }, [loop?.enabled, loop?.startBeat, loop?.endBeat, sampleRate, input.bpm, engine]);

  // Background / screen lock: stop, and say why.
  useEffect(() => {
    const onHide = (): void => {
      if (document.visibilityState === 'hidden' && engineRef.current?.state === 'playing') {
        engineRef.current.pause('interrupted');
        setNote('Playback stopped when the phone locked or the page went to the background. Tap play to carry on.');
      }
    };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, []);

  const toggle = useCallback((): void => {
    const engine = engineRef.current;
    if (!engine) return;
    if (engine.state === 'playing') {
      engine.pause();
      return;
    }
    if (isIOS() && !toldSilentSwitch.current) {
      toldSilentSwitch.current = true;
      setNote(SILENT_SWITCH_NOTE);
    }
    void engine.play();
  }, []);

  const seek = useCallback(
    (beat: number): void => {
      engineRef.current?.seek(Math.round((beat * 60 * sampleRate) / latest.current.bpm));
    },
    [sampleRate]
  );

  return {
    available: !!engine,
    state,
    playing: state === 'playing',
    toggle,
    seek,
    peaks,
    note,
    dismissNote: () => setNote(null),
  };
}

/**
 * Loops from words: say what the loop should sound like, and choose from what comes back. Only loops that match the scene's
 * tempo, beat and chords are offered. Made for a phone first: one column, every control as large as a thumb.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TrackRow, WaveformView, type MusicalContext, type PluginUIProps } from '@signalsandsorcery/plugin-sdk';

import { madeFrom } from '../../../shared/audio/loops-from-words/cut';
import { IN_PAGE, musicOf, type KeptLoop, type LoopBatch, type LoopMaker, type LoopUsage } from '../../../shared/audio/loops-from-words/maker';
import { parseWavHeader, tileWav } from '../../../shared/audio/loop-wav';
import { MOST_WORDS, mostBars, partsAround, planLoops, type LoopWish, type PartAround } from '../../../shared/audio/loops-from-words/wish';
import { plainError } from '../../../shared/plain-error';

/** What the panel needs beside the usual plug-in host. */
export interface LoopsStudio {
  maker: LoopMaker;
  projectId(): string | null;
  /** Plays a loop by itself, or round and round with the playing scene. `ended` is called when it is over. */
  listen(wav: Uint8Array, bars: number, ended: () => void): Promise<void>;
  silence(): Promise<void>;
  /** A new track of this panel that plays the loop for the whole scene: one step for Undo. */
  place(sceneId: string, name: string, wav: Uint8Array): Promise<void>;
}

const BUTTON = 'min-h-[44px] sm:min-h-[28px] px-3 sm:px-2 py-1 rounded text-sm sm:text-[11px] border border-sas-border text-sas-text hover:border-sas-accent disabled:opacity-40';
const MAIN = 'min-h-[44px] sm:min-h-[32px] px-4 py-1 rounded text-base sm:text-xs font-semibold border border-sas-accent text-sas-accent hover:bg-sas-accent/10 disabled:opacity-40';
const NOTE = 'text-xs sm:text-[10px] text-sas-muted';
const barsOf = (count: number): string => `${count} ${count === 1 ? 'bar' : 'bars'}`;

/** The scene's length, and what goes into it a whole number of times. */
export function loopLengths(sceneBars: number, bpm: number, meter: string): number[] {
  const most = mostBars(bpm, meter);
  return [1, 2, 4, 8, 16].map((times) => sceneBars / times).filter((bars) => Number.isInteger(bars) && bars <= most);
}

/** What one more request costs of the day, or nothing where the account did not say. */
export function leftWords(usage: LoopUsage | null): string | null {
  if (!usage) return null;
  if (usage.left === 0 || usage.songsLeft === 0) return 'Nothing is left for today. Try again tomorrow.';
  const left = Math.min(usage.left, usage.songsLeft ?? Infinity);
  return `Each request uses 1 of today's audio generations. ${left} left.`;
}

function useSeconds(since: number | null): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (since === null) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [since]);
  return since === null ? 0 : Math.max(0, Math.floor((now - since) / 1000));
}

interface LoopRowProps {
  loop: KeptLoop;
  label: string;
  playing: boolean;
  /** Why it cannot be used, or null. */
  blocked: string | null;
  offered: boolean;
  onListen(): void;
  onUse(): void;
}
const LoopRow: React.FC<LoopRowProps> = ({ loop, label, playing, blocked, offered, onListen, onUse }) => {
  const words = [...loop.misses, ...loop.unknown, madeFrom(loop)].filter((one): one is string => Boolean(one));
  return (
    <li className="flex flex-col gap-1 rounded border border-sas-border p-2" data-testid={offered ? 'word-loop' : 'word-loop-missed'}>
      <div className="flex items-center gap-2">
        <span className="flex-1 min-w-0 truncate text-sm sm:text-[11px] text-sas-text">{label}</span>
        <button type="button" className={BUTTON} data-testid="word-loop-listen" aria-label={playing ? `Stop ${label}` : `Listen to ${label}`} onClick={onListen}>
          {playing ? 'Stop' : 'Listen'}
        </button>
        {offered && (
          <button type="button" className={BUTTON} data-testid="word-loop-use" aria-label={`Use ${label}`} disabled={blocked !== null} title={blocked ?? undefined} onClick={onUse}>
            Use
          </button>
        )}
      </div>
      {words.length > 0 && <p className={NOTE} data-testid="word-loop-notes">{words.join(' ')}</p>}
    </li>
  );
};

interface Used { id: string; name: string; filePath: string; state: { muted: boolean; solo: boolean; volume: number; pan: number } }

/** The loops that are in the scene: tracks like any other. */
const UsedLoops: React.FC<{ host: PluginUIProps['host']; used: Used[]; onProblem(error: string): void; onChanged(): void }> = ({ host, used, onProblem, onChanged }) => {
  const [open, setOpen] = useState<string | null>(null);
  const [shown, setShown] = useState<Record<string, Partial<Used['state']>>>({});
  useEffect(() => setShown({}), [used]);
  const change = (id: string, part: Partial<Used['state']>, apply: Promise<unknown>): void => {
    setShown((all) => ({ ...all, [id]: { ...all[id], ...part } }));
    apply.catch((error: unknown) => {
      console.warn('[loops] track change refused', error);
      setShown((all) => ({ ...all, [id]: {} }));
      onProblem('The track could not be changed.');
    });
  };
  if (!used.length) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="word-loops-used">
      {used.map(({ id, name, filePath, state }) => {
        const now = { ...state, ...shown[id] };
        return (
          <TrackRow
            key={id}
            track={{ id, name }}
            runtimeState={now}
            drawerOpen={open === id}
            drawerTab="fx"
            accentColor="#6af2c5"
            onMuteToggle={() => change(id, { muted: !now.muted }, host.setTrackMute(id, !now.muted))}
            onSoloToggle={() => change(id, { solo: !now.solo }, host.setTrackSolo(id, !now.solo))}
            onVolumeChange={(volume) => change(id, { volume }, host.setTrackVolume(id, volume))}
            onPanChange={(pan) => change(id, { pan }, host.setTrackPan(id, pan))}
            onDelete={() => { host.deleteTrack(id).then(onChanged, () => onProblem('The track could not be deleted.')); }}
            externalFxHost={host}
            onToggleFxDrawer={() => setOpen(open === id ? null : id)}
            contentSlot={(
              <div className="flex items-center gap-2 px-2 py-1 min-w-0" data-testid="word-loop-track">
                <span className="w-24 truncate text-[10px] text-sas-muted shrink-0" title={name}>{name}</span>
                <div className="flex-1 min-w-0 h-8"><WaveformView host={host} filePath={filePath} className="w-full h-8" /></div>
              </div>
            )}
          />
        );
      })}
    </div>
  );
};

export function createLoopsPanel(studioOf: () => LoopsStudio | null): React.FC<PluginUIProps> {
  const LoopsPanel: React.FC<PluginUIProps> = ({ host, activeSceneId, isAuthenticated, sceneContext }) => {
    const studio = studioOf();
    const maker = studio?.maker ?? null;
    const [words, setWords] = useState('');
    const [drums, setDrums] = useState(false);
    const [voice, setVoice] = useState(false);
    const [length, setLength] = useState<number | null>(null);
    const [music, setMusic] = useState<{ context: MusicalContext; around: PartAround[] } | null>(null);
    const [batches, setBatches] = useState<LoopBatch[]>([]);
    const [used, setUsed] = useState<Used[]>([]);
    const [playing, setPlaying] = useState<string | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [, setTold] = useState(0);
    const listening = useRef(0);
    const sceneNow = useRef(activeSceneId);
    sceneNow.current = activeSceneId;

    const readMusic = useCallback(async (): Promise<typeof music> => {
      if (!activeSceneId) return null;
      const [context, around] = await Promise.all([host.getMusicalContext(), host.getGenerationContext()]);
      return { context, around: partsAround(around.concurrentTracks) };
    }, [host, activeSceneId]);
    const readUsed = useCallback(async (): Promise<Used[]> => {
      if (!activeSceneId) return [];
      return Promise.all((await host.getPluginSampleTracks()).map(async ({ track, sample }) => {
        const { muted, soloed: solo, volume, pan } = await host.getTrackInfo(track.id);
        return { id: track.id, name: track.name, filePath: sample.filePath, state: { muted, solo, volume, pan } };
      }));
    }, [host, activeSceneId]);
    const readBatches = useCallback(async (): Promise<LoopBatch[]> => {
      const project = studio?.projectId();
      return maker && project && activeSceneId ? maker.batches(project, activeSceneId) : [];
    }, [maker, studio, activeSceneId]);

    /** Reads again, and drops an answer that belongs to a scene that is no longer shown. */
    const refresh = useCallback((): void => {
      const scene = activeSceneId;
      const show = <T,>(read: Promise<T>, set: (value: T) => void): void => {
        read.then((value) => { if (sceneNow.current === scene) set(value); }, (error: unknown) => console.warn('[loops] could not be read', error));
      };
      show(readMusic(), setMusic);
      show(readUsed(), setUsed);
      show(readBatches(), setBatches);
    }, [activeSceneId, readMusic, readUsed, readBatches]);
    useEffect(refresh, [refresh, sceneContext]);
    useEffect(() => host.onAfterAgentMutation?.(refresh), [host, refresh]);
    useEffect(() => maker?.watch(() => { setTold((n) => n + 1); refresh(); }), [maker, refresh]);
    useEffect(() => { if (isAuthenticated) void maker?.askUsage(); }, [maker, isAuthenticated]);

    const silence = useCallback((): void => {
      listening.current += 1;
      setPlaying(null);
      studio?.silence().catch(() => undefined);
    }, [studio]);
    useEffect(() => silence, [silence, activeSceneId]);
    useEffect(() => { setLength(null); setProblem(null); }, [activeSceneId]);

    const lengths = useMemo(() => (music ? loopLengths(music.context.bars, music.context.bpm, music.context.timeSignature) : []), [music]);
    const bars = length !== null && lengths.includes(length) ? length : lengths[0] ?? 0;
    const wishOf = useCallback(({ context, around }: NonNullable<typeof music>, loopBars: number): LoopWish => ({
      words, bars: loopBars, bpm: context.bpm, meter: context.timeSignature, key: context.key, mode: context.mode,
      chords: context.chordProgression, genre: context.genre, around, drums, voice,
    }), [words, drums, voice]);

    const working = maker?.underWay ?? null;
    const seconds = useSeconds(working?.since ?? null);
    const usage = leftWords(maker?.left ?? null);

    const create = async (): Promise<void> => {
      const project = studio?.projectId();
      if (!maker || !project || !activeSceneId) return;
      setProblem(null);
      silence();
      // What the other parts play is read now: they may have changed since the panel was opened.
      const now = await readMusic().catch(() => null);
      if (!now) return setProblem('The scene could not be read. Try again.');
      const reply = await maker.make(project, activeSceneId, wishOf(now, bars));
      if (!reply.ok && sceneNow.current === activeSceneId) setProblem(plainError(reply.error, 'The loops could not be made. Try again.'));
    };

    const listen = async (batch: LoopBatch, loop: KeptLoop): Promise<void> => {
      if (!studio || !maker) return;
      const same = playing === loop.id;
      silence();
      if (same) return;
      const mine = listening.current;
      setPlaying(loop.id);
      try {
        const wav = await maker.sound(loop);
        if (mine !== listening.current) return;
        await studio.listen(wav, batch.bars, () => { if (mine === listening.current) setPlaying(null); });
      } catch (error) {
        if (mine !== listening.current) return;
        silence();
        setProblem(plainError(error, 'This loop cannot be played.'));
      }
    };

    const use = async (batch: LoopBatch, loop: KeptLoop, label: string): Promise<void> => {
      if (!studio || !maker || !activeSceneId || !music) return;
      silence();
      try {
        const wav = await maker.sound(loop);
        const seconds = (music.context.bars * batch.quartersPerBar * 60) / batch.bpm;
        await studio.place(activeSceneId, label, tileWav(wav, parseWavHeader(wav), seconds));
        refresh();
      } catch (error) {
        setProblem(plainError(error, 'The loop could not be placed.'));
      }
    };

    /** Why the loops of a request do not fit the scene as it is now, or null. */
    const outdated = (batch: LoopBatch): string | null => {
      if (!music) return null;
      const now = planLoops({ ...wishOf(music, batch.bars), words: batch.words });
      if (now.ok && musicOf(now.plan) === batch.music && Number.isInteger(music.context.bars / batch.bars)) return null;
      return 'The scene has another tempo, length or other chords now, so these do not fit it.';
    };

    const copyDetails = (batch: LoopBatch): void => {
      const { sent, prompt, words: said, bars: loopBars, bpm, music: made, at } = batch;
      const about = (loops: KeptLoop[]): unknown[] => loops.map(({ passes, misses, unknown, measured }) => ({ passes, misses, unknown, measured }));
      navigator.clipboard.writeText(JSON.stringify({ at, words: said, bars: loopBars, bpm, music: made, sent, prompt, offered: about(batch.loops), missed: about(batch.missed) }, null, 1))
        .then(() => host.showToast('success', 'Details copied'), () => setProblem('The details could not be copied.'));
    };

    if (!studio || !maker) return <p className={`${NOTE} p-3`}>Loops from words are not available here yet.</p>;
    const blocked = !activeSceneId ? 'Choose a scene first.' : !isAuthenticated ? 'Sign in to make loops.'
      : music && !lengths.length ? 'This scene is too long for a loop, even in parts.' : null;
    const context = music?.context;
    const others = music?.around.length ?? 0;
    return (
      <div className="flex flex-col gap-3 p-3" data-testid="word-loops-panel">
        <label className="flex flex-col gap-1 text-sm sm:text-xs text-sas-text">
          What should the loop sound like?
          <textarea
            data-testid="word-loops-words"
            rows={2}
            maxLength={MOST_WORDS}
            value={words}
            onChange={(event) => setWords(event.target.value)}
            placeholder="warm tape strings, slow swells"
            className="w-full rounded border border-sas-border bg-sas-panel-alt p-2 text-base sm:text-xs text-sas-text"
          />
        </label>
        {context && (
          <p className={NOTE} data-testid="word-loops-music">
            {`Made for this scene: ${context.key} ${context.mode}, ${context.bpm} BPM, ${context.timeSignature}, ${context.chordProgression.length ? 'its chords' : 'no chords'}${others ? `, beside ${others} other ${others === 1 ? 'part' : 'parts'}` : ''}.`}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm sm:text-xs text-sas-text">
          <label className="flex min-h-[44px] sm:min-h-0 items-center gap-2">
            Length
            <select data-testid="word-loops-length" value={bars} onChange={(event) => setLength(Number(event.target.value))} className="min-h-[36px] sm:min-h-0 rounded-sm border border-sas-border bg-sas-panel-alt px-1 text-base sm:text-xs">
              {lengths.map((count) => <option key={count} value={count}>{barsOf(count)}</option>)}
            </select>
          </label>
          <label className="flex min-h-[44px] sm:min-h-0 items-center gap-2"><input type="checkbox" className="h-5 w-5 sm:h-3 sm:w-3" checked={drums} onChange={(event) => setDrums(event.target.checked)} />Drums</label>
          <label className="flex min-h-[44px] sm:min-h-0 items-center gap-2"><input type="checkbox" className="h-5 w-5 sm:h-3 sm:w-3" checked={voice} onChange={(event) => setVoice(event.target.checked)} />Voice</label>
        </div>
        {working ? (
          <div className="flex items-center gap-3" role="status" data-testid="word-loops-working">
            <span className="flex-1 text-sm sm:text-xs text-sas-text">
              {working.stage === 'service' ? 'Waiting for the sound' : 'Cutting and measuring the loops'}
              {` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}
            </span>
            {working.stage === 'service' && <button type="button" className={BUTTON} data-testid="word-loops-stop" onClick={maker.stop}>Stop</button>}
          </div>
        ) : (
          <button type="button" className={MAIN} data-testid="word-loops-create" disabled={blocked !== null || !music || !words.trim() || maker.left?.left === 0 || maker.left?.songsLeft === 0} onClick={() => void create()}>Create</button>
        )}
        {(blocked ?? usage) && <p className={NOTE} data-testid="word-loops-left">{blocked ?? usage}</p>}
        {problem && <p role="alert" className="text-sm sm:text-xs text-sas-danger" data-testid="word-loops-problem">{problem}</p>}
        {batches.map((batch) => {
          const why = outdated(batch);
          return (
            <section key={batch.id} className="flex flex-col gap-2" data-testid="word-loops-batch" aria-label={batch.words}>
              <h4 className="text-sm sm:text-xs text-sas-text break-words">{batch.words}<span className="text-sas-muted">{` · ${barsOf(batch.bars)}`}</span></h4>
              {!batch.loops.length && <p className="text-sm sm:text-xs text-sas-text" data-testid="word-loops-none">None of the loops that came back matches the scene. You can listen to them below, or create again.</p>}
              {[...batch.loops, ...batch.missed].some(({ place }) => place === IN_PAGE) && <p className={NOTE}>This browser has no room left: these loops are gone when the page is closed.</p>}
              {why && <p className={NOTE} data-testid="word-loops-outdated">{why}</p>}
              <ul className="flex flex-col gap-2">
                {batch.loops.map((loop, i) => {
                  const label = `Loop ${i + 1}`;
                  return <LoopRow key={loop.id} loop={loop} label={label} offered blocked={why} playing={playing === loop.id} onListen={() => void listen(batch, loop)} onUse={() => void use(batch, loop, `${batch.words.slice(0, 40)} ${i + 1}`)} />;
                })}
              </ul>
              {batch.missed.length > 0 && (
                <details>
                  <summary className="min-h-[44px] sm:min-h-0 flex items-center cursor-pointer text-sm sm:text-[11px] text-sas-muted" data-testid="word-loops-misses">{`${batch.missed.length} that ${batch.missed.length === 1 ? 'does' : 'do'} not match`}</summary>
                  <ul className="flex flex-col gap-2 pt-2">
                    {batch.missed.map((loop, i) => <LoopRow key={loop.id} loop={loop} label={`Miss ${i + 1}`} offered={false} blocked={null} playing={playing === loop.id} onListen={() => void listen(batch, loop)} onUse={() => undefined} />)}
                  </ul>
                </details>
              )}
              <div className="flex gap-2">
                <button type="button" className={BUTTON} data-testid="word-loops-copy" onClick={() => copyDetails(batch)}>Copy details</button>
                <button type="button" className={BUTTON} data-testid="word-loops-delete" onClick={() => { silence(); void maker.remove(studio.projectId() ?? '', batch.id); }}>Delete</button>
              </div>
            </section>
          );
        })}
        <UsedLoops host={host} used={used} onProblem={setProblem} onChanged={refresh} />
      </div>
    );
  };
  return LoopsPanel;
}

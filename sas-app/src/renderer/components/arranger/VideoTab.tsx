/**
 * The Video tab: the film of the open song. One film that was cut to the whole song gives every scene its stretch;
 * a scene can have a clip of its own instead. The files are made ready in a folder, and the artist says where they
 * will stand when the song is published.
 *
 * It keeps no truth of its own: every action answers the whole view and the tab shows that.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';

import type { StoryboardClip } from '../../../shared/sasplay/song-visuals';
import type { SongVisualsAddressCheck, SongVisualsChange, SongVisualsClipChange, SongVisualsProgress, SongVisualsReply, SongVisualsRow, SongVisualsView } from '../../../shared/sasplay/song-visuals-view';

export interface SongVisualsApi {
  read: () => Promise<SongVisualsReply>;
  chooseFilm: () => Promise<SongVisualsReply<string | null>>;
  takeFilm: (source: string, sceneId?: string) => Promise<SongVisualsReply>;
  layAlong: () => Promise<SongVisualsReply>;
  still: (sceneId: string) => Promise<SongVisualsReply<string | null>>;
  frame: (film: string, atMs: number) => Promise<SongVisualsReply<string | null>>;
  checkAddress: () => Promise<SongVisualsReply<SongVisualsAddressCheck>>;
  change: (change: SongVisualsChange) => Promise<SongVisualsReply>;
  forget: () => Promise<SongVisualsReply>;
  stop: () => Promise<SongVisualsReply<boolean>>;
  revealFolder: () => Promise<SongVisualsReply<string>>;
  onProgress: (callback: (progress: SongVisualsProgress) => void) => () => void;
  pathOfFile: (file: File) => string;
}

const LABEL = 'block text-[10px] font-mono text-sas-muted uppercase tracking-wider mb-1';
const INPUT = 'px-2 py-1 text-xs bg-sas-panel-alt border border-sas-border rounded text-sas-text focus:border-sas-accent focus:outline-none';
const TAIL_MS = 2000;

/** 215730 → "3:35.7" */
export const clock = (ms: number): string => {
  const tenths = Math.round(ms / 100);
  return `${Math.floor(tenths / 600)}:${String(Math.floor((tenths % 600) / 10)).padStart(2, '0')}.${tenths % 10}`;
};
/** "1:26.3", "86.3" or "86,3" → milliseconds, or null when it is no time */
export const fromClock = (text: string): number | null => {
  const found = /^\s*(?:(\d{1,3}):)?(\d{1,5})(?:[.,](\d{1,3}))?\s*$/.exec(text);
  if (!found) return null;
  const [, minutes, seconds, part] = found;
  if (minutes !== undefined && Number(seconds) > 59) return null;
  return Number(minutes ?? 0) * 60_000 + Number(seconds) * 1000 + Math.round(Number(`0.${part ?? '0'}`) * 1000);
};
const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`;
const asChange = (clip: StoryboardClip): SongVisualsClipChange => ({ film: clip.film, inMs: clip.inMs, outMs: clip.outMs, tailHandleMs: clip.tailHandleMs, overflow: clip.overflow, focalPoint: clip.focalPoint });

/** A place a film file can be dropped on: it is marked while a file hangs over it. */
function useFilmDrop(busy: boolean, onFilm: (file: File) => void): { over: boolean; handlers: Pick<React.HTMLAttributes<HTMLElement>, 'onDragOver' | 'onDragLeave' | 'onDrop'> } {
  const [over, setOver] = useState(false);
  const files = (e: React.DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  return {
    over,
    handlers: {
      onDragOver: (e): void => {
        if (busy || !files(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setOver(true);
      },
      onDragLeave: (): void => setOver(false),
      onDrop: (e): void => {
        setOver(false);
        if (busy || !files(e)) return;
        e.preventDefault();
        e.stopPropagation();
        const file = e.dataTransfer.files[0];
        if (file) onFilm(file);
      },
    },
  };
}

function Still({ api, sceneId, of }: { api: SongVisualsApi; sceneId: string; of: string | undefined }): React.ReactElement {
  const [address, setAddress] = useState<string | null>(null);
  useEffect(() => {
    let mine = true;
    setAddress(null);
    if (of) void api.still(sceneId).then((reply) => mine && reply.ok && setAddress(reply.data), () => undefined);
    return () => { mine = false; };
  }, [api, sceneId, of]);
  return address
    ? <img src={address} alt="" className="w-24 h-[54px] object-cover rounded border border-sas-border flex-shrink-0" data-testid={`video-still-${sceneId}`} />
    : <div className="w-24 h-[54px] rounded border border-sas-border bg-sas-panel-alt flex-shrink-0" aria-hidden="true" />;
}

/** What a row looks at in the film: the frame a clip begins or ends with, or the frame its still is of, to choose its middle. */
type Looking = { what: 'from' | 'to' | 'middle'; ms: number };
const LOOK_WORDS = { from: 'begins with', to: 'ends with', middle: 'click the middle of the picture' } as const;

/**
 * One whole frame of the film, asked for a moment after the time stands still. With `onMiddle` a click says where
 * the middle of the scene's picture is, and a ring shows where it is now.
 */
function Look({ api, sceneId, film, looking, middle, onMiddle }: {
  api: SongVisualsApi; sceneId: string; film: string; looking: Looking; middle: readonly [number, number]; onMiddle?: (x: number, y: number) => void;
}): React.ReactElement {
  const [shown, setShown] = useState<{ address: string; ms: number } | null>(null);
  const { ms, what } = looking;
  useEffect(() => {
    let mine = true;
    const soon = setTimeout(() => {
      void api.frame(film, ms).then((reply) => mine && reply.ok && reply.data && setShown({ address: reply.data, ms }), () => undefined);
    }, 150);
    return () => { mine = false; clearTimeout(soon); };
  }, [api, film, ms]);
  const click = (e: React.MouseEvent<HTMLImageElement>): void => {
    const box = e.currentTarget.getBoundingClientRect();
    if (!onMiddle || box.width <= 0 || box.height <= 0) return;
    const part = (at: number, length: number): number => Math.round(Math.min(1, Math.max(0, at / length)) * 100) / 100;
    onMiddle(part(e.clientX - box.left, box.width), part(e.clientY - box.top, box.height));
  };
  return (
    <figure className="flex-shrink-0 m-0" data-testid={`video-look-${sceneId}`} data-look={what}>
      <div className="relative inline-block h-[108px] min-w-[96px] rounded border border-sas-accent bg-sas-panel-alt overflow-hidden align-top">
        {shown && (
          <img
            src={shown.address} alt="" data-at={shown.ms} data-testid={`video-look-frame-${sceneId}`}
            className={`h-[108px] w-auto block ${onMiddle ? 'cursor-crosshair' : ''}`} onMouseDown={(e): void => e.preventDefault()} onClick={click}
          />
        )}
        {shown && what === 'middle' && (
          <span
            className="absolute w-4 h-4 -ml-2 -mt-2 rounded-full border-2 border-sas-accent shadow pointer-events-none" aria-hidden="true"
            data-testid={`video-middle-mark-${sceneId}`} style={{ left: `${middle[0] * 100}%`, top: `${middle[1] * 100}%` }}
          />
        )}
      </div>
      <figcaption className="text-[10px] text-sas-muted font-mono tabular-nums">{what === 'middle' ? LOOK_WORDS.middle : `${LOOK_WORDS[what]} ${clock(ms)}`}</figcaption>
    </figure>
  );
}

function Row({ api, row, filmMs, own, busy, onClip, onOwn, onDropped }: {
  api: SongVisualsApi; row: SongVisualsRow; filmMs: number; own: boolean; busy: boolean;
  onClip: (sceneId: string, clip: SongVisualsClipChange) => void; onOwn: (sceneId: string) => void; onDropped: (sceneId: string, file: File) => void;
}): React.ReactElement {
  const drop = useFilmDrop(busy, (file) => onDropped(row.sceneId, file));
  const { clip } = row;
  const [from, setFrom] = useState(clip ? clock(clip.inMs) : '');
  const [to, setTo] = useState(clip ? clock(clip.outMs) : '');
  const [said, setSaid] = useState<string | null>(null);
  const [looking, setLooking] = useState<Looking | null>(null);
  const inMs = clip?.inMs;
  const outMs = clip?.outMs;
  useEffect(() => {
    setFrom(inMs === undefined ? '' : clock(inMs));
    setTo(outMs === undefined ? '' : clock(outMs));
    setSaid(null);
    setLooking(null);
  }, [inMs, outMs]);
  /** While a time is written, the frame at that time is shown; a time that cannot be read leaves the last frame. */
  const look = (what: 'from' | 'to', text: string): void => {
    if (!clip) return;
    const kept = what === 'from' ? clip.inMs : clip.outMs;
    const ms = text === clock(kept) ? kept : fromClock(text);
    if (ms !== null && ms <= filmMs) setLooking({ what, ms });
  };

  const keep = (): void => {
    if (!clip) return;
    // a time that was not rewritten keeps its millisecond: the tab shows tenths, the clip is exact
    const start = from === clock(clip.inMs) ? clip.inMs : fromClock(from);
    const end = to === clock(clip.outMs) ? clip.outMs : fromClock(to);
    if (start === null || end === null) return setSaid('Write a time as 1:26.5 or as seconds.');
    if (start === clip.inMs && end === clip.outMs) return setSaid(null);
    if (end > filmMs) return setSaid(`The film ends at ${clock(filmMs)}.`);
    if (end < start + 100) return setSaid('A clip ends after it starts.');
    setSaid(null);
    onClip(row.sceneId, { ...asChange(clip), inMs: start, outMs: end, tailHandleMs: Math.max(0, Math.min(TAIL_MS, filmMs - end)) });
  };
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') e.currentTarget.blur();
  };
  useEffect(() => {
    if (looking?.what !== 'middle') return undefined;
    const leave = (e: KeyboardEvent): void => { if (e.key === 'Escape') setLooking(null); };
    window.addEventListener('keydown', leave);
    return () => window.removeEventListener('keydown', leave);
  }, [looking?.what]);
  /** The two times are one change: going from one to the other keeps nothing yet. */
  const onLeave = (e: React.FocusEvent<HTMLInputElement>): void => {
    const next = e.relatedTarget;
    if (next instanceof HTMLElement && next.dataset.clipTime === row.sceneId) return;
    setLooking(null);
    keep();
  };

  return (
    <li
      className={`flex items-center gap-3 px-3 py-2 border-b border-sas-border/60 ${drop.over ? 'outline outline-1 outline-sas-accent' : ''}`}
      data-testid={`video-row-${row.sceneId}`} data-drop-over={drop.over ? 'true' : undefined} {...drop.handlers}
    >
      {clip && looking ? (
        <Look
          api={api} sceneId={row.sceneId} film={clip.film} looking={looking} middle={clip.focalPoint}
          onMiddle={looking.what !== 'middle' ? undefined : (x, y): void => {
            setLooking(null);
            if (x !== clip.focalPoint[0] || y !== clip.focalPoint[1]) onClip(row.sceneId, { ...asChange(clip), focalPoint: [x, y] });
          }}
        />
      ) : clip ? (
        <button
          type="button" className="p-0 border-0 bg-transparent flex-shrink-0 rounded focus:outline-none focus-visible:ring-1 focus-visible:ring-sas-accent" disabled={busy}
          data-testid={`video-middle-${row.sceneId}`} title="Choose the middle of the picture" aria-label={`Choose the middle of the picture of ${row.name}`}
          onClick={(): void => setLooking({ what: 'middle', ms: clip.inMs + Math.min(250, Math.floor((clip.outMs - clip.inMs) / 4)) })}
        >
          <Still api={api} sceneId={row.sceneId} of={clip.poster?.sha256} />
        </button>
      ) : (
        <Still api={api} sceneId={row.sceneId} of={undefined} />
      )}
      <div className="min-w-0 w-56 flex-shrink-0">
        <div className="text-xs text-sas-text truncate">{row.name}</div>
        <div className="text-[11px] text-sas-muted font-mono tabular-nums whitespace-nowrap">{row.bars} bars · {clock(row.startMs)} in the song</div>
      </div>
      {clip ? (
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <label className="flex items-center gap-1 text-[11px] text-sas-muted">
            From
            <input className={`${INPUT} w-[4.5rem] font-mono tabular-nums`} data-testid={`video-from-${row.sceneId}`} value={from} disabled={busy} data-clip-time={row.sceneId} onFocus={(): void => look('from', from)} onChange={(e): void => { setFrom(e.target.value); look('from', e.target.value); }} onBlur={onLeave} onKeyDown={onKey} />
          </label>
          <label className="flex items-center gap-1 text-[11px] text-sas-muted">
            to
            <input className={`${INPUT} w-[4.5rem] font-mono tabular-nums`} data-testid={`video-to-${row.sceneId}`} value={to} disabled={busy} data-clip-time={row.sceneId} onFocus={(): void => look('to', to)} onChange={(e): void => { setTo(e.target.value); look('to', e.target.value); }} onBlur={onLeave} onKeyDown={onKey} />
          </label>
          <label className="flex items-center gap-1 text-[11px] text-sas-muted">
            When the scene plays longer
            <select className={INPUT} data-testid={`video-overflow-${row.sceneId}`} value={clip.overflow} disabled={busy} onChange={(e): void => onClip(row.sceneId, { ...asChange(clip), overflow: e.target.value as StoryboardClip['overflow'] })}>
              <option value="crossfade-loop">play the clip again</option>
              <option value="fit-rate">slow the clip to fit</option>
            </select>
          </label>
          {own && <span className="text-[11px] text-sas-muted" data-testid={`video-own-${row.sceneId}`}>a clip of its own</span>}
          {said && <span className="text-[11px] text-sas-danger" role="alert">{said}</span>}
        </div>
      ) : (
        <span className="text-[11px] text-sas-muted" data-testid={`video-none-${row.sceneId}`}>No picture: this scene shows its glyph.</span>
      )}
      <button className="sas-btn-secondary ml-auto flex-shrink-0" data-testid={`video-own-clip-${row.sceneId}`} disabled={busy} onClick={(): void => onOwn(row.sceneId)}>
        {own ? 'Another clip…' : 'Its own clip…'}
      </button>
    </li>
  );
}

export function VideoTab({ api, refreshKey }: { api: SongVisualsApi; refreshKey?: unknown }): React.ReactElement {
  const [view, setView] = useState<SongVisualsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [address, setAddress] = useState('');
  /** What asking the address found, for the address it was asked of; 'asking' while it is asked. */
  const [asked, setAsked] = useState<{ of: string; found: SongVisualsAddressCheck | 'asking' } | null>(null);
  const running = useRef(0);

  /** One action: the tab is busy while it runs, then shows what it answered. */
  const run = useCallback(async (words: string | null, action: () => Promise<SongVisualsReply>): Promise<void> => {
    const mine = (running.current += 1);
    if (words) setBusy(words);
    let reply: SongVisualsReply;
    try {
      reply = await action();
    } catch (thrown) {
      reply = { ok: false, errorCode: 'VISUALS_FAILED', error: thrown instanceof Error ? thrown.message : String(thrown) };
    }
    if (mine !== running.current) return; // a later action answers
    setBusy(null);
    if (reply.ok) {
      setView(reply.data);
      setAddress(reply.data.baseAddress);
      setError(null);
    } else {
      setError(reply.errorCode === 'STOPPED' ? null : reply.error);
    }
  }, []);

  useEffect(() => {
    void run(null, () => api.read());
  }, [api, refreshKey, run]);
  useEffect(
    () => api.onProgress(({ what, done, of }) => setBusy((now) => (now === null ? now : what === 'film' ? 'Making the film ready…' : `Cutting the stills and loops: ${done} of ${of}…`))),
    [api],
  );

  const choose = async (sceneId?: string): Promise<void> => {
    const picked = await api.chooseFilm();
    if (!picked.ok) return setError(picked.error);
    if (picked.data === null) return;
    const source = picked.data;
    await run('Making the film ready…', () => api.takeFilm(source, sceneId));
  };
  /** A file dropped on the card is the song's film; on a row, that scene's own clip. */
  const dropped = (file: File, sceneId?: string): void => {
    const source = api.pathOfFile(file);
    if (!source) return setError('That is not a file of this computer. Drop a video file from a folder.');
    void run('Making the film ready…', () => api.takeFilm(source, sceneId));
  };
  const card = useFilmDrop(busy !== null, (file) => dropped(file));
  const change = (patch: Partial<SongVisualsChange>, clip?: [string, SongVisualsClipChange]): void => {
    if (!view) return;
    const clips: Record<string, SongVisualsClipChange> = {};
    for (const [sceneId, kept] of Object.entries(view.storyboard.clips)) clips[sceneId] = asChange(kept);
    if (clip) clips[clip[0]] = clip[1];
    void run('Saving…', () => api.change({ joinStyle: view.storyboard.joinStyle, baseAddress: view.baseAddress, clips, ...patch }));
  };

  if (!view) {
    return <div className="flex-1 flex items-center justify-center text-xs text-sas-muted p-6" data-testid="video-tab">{error ?? 'Loading…'}</div>;
  }
  const films = Object.entries(view.storyboard.films);
  const whole = films.find(([name]) => name === 'film')?.[1];
  const shown = Object.values(view.storyboard.clips);
  const files = films.length + shown.filter(({ poster }) => poster).length + shown.filter(({ loop }) => loop).length;
  const working = busy !== null;
  const withPictures = films.length > 0;

  return (
    <div className="flex-1 min-h-0 overflow-y-auto" data-testid="video-tab">
      <section
        className={`m-3 p-3 rounded border bg-sas-panel ${card.over ? 'border-sas-accent' : 'border-sas-border'}`}
        data-testid="video-card" data-drop-over={card.over ? 'true' : undefined} {...card.handlers}
      >
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-sas-brass mb-2">✦ Song film</div>
        {whole ? (
          <p className="text-xs text-sas-text mb-2 font-mono tabular-nums" data-testid="video-film">
            {whole.fileName} <span className="text-sas-muted">· {whole.width} × {whole.height} · {clock(whole.durationMs)} · {megabytes(whole.bytes)}</span>
          </p>
        ) : (
          <p className="text-xs text-sas-muted mb-2 max-w-prose" data-testid="video-empty">
            This song has no film. Choose one that was cut to the whole song, or drop it here: every scene gets the stretch that plays under it. A song without a film shows its glyphs, as before.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <button className="sas-btn-primary" data-testid="video-choose" disabled={working} onClick={(): void => void choose()}>{whole ? 'Another film…' : 'Choose the film…'}</button>
          {whole && <button className="sas-btn-secondary" data-testid="video-lay-along" disabled={working} onClick={(): void => void run('Cutting the stills and loops…', () => api.layAlong())}>Lay it along the song again</button>}
          {withPictures && <button className="sas-btn-danger" data-testid="video-forget" disabled={working} onClick={(): void => void run('Taking the pictures away…', () => api.forget())}>Take the pictures away</button>}
          {working && (
            <span className="flex items-center gap-2 text-[11px] text-sas-muted" role="status" data-testid="video-busy">
              {busy}
              <button className="sas-btn-secondary" data-testid="video-stop" onClick={(): void => void api.stop()}>Stop</button>
            </span>
          )}
        </div>
        {error && <p className="text-[11px] text-sas-danger mb-2" role="alert" data-testid="video-error">{error}</p>}
        {view.note && <p className="text-[11px] text-sas-danger mb-2" data-testid="video-note">{view.note}</p>}
        {view.strayClips.length > 0 && (
          <p className="text-[11px] text-sas-brass mb-2" data-testid="video-stray">
            {view.strayClips.length === 1 ? 'One clip belongs' : `${view.strayClips.length} clips belong`} to a part of the song that moved or is gone, and {view.strayClips.length === 1 ? 'is' : 'are'} left out of the song.
            {whole ? ' Lay the film along the song again to fit it to the song as it is now.' : ''}
          </p>
        )}
        {withPictures && (
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex-1 min-w-[16rem]">
              <span className={LABEL}>Where the files will stand</span>
              <input
                className={`${INPUT} w-full`} data-testid="video-address" value={address} disabled={working} placeholder="https://… or a folder beside the song's page"
                onChange={(e): void => setAddress(e.target.value)}
                onBlur={(): void => { if (address.trim() !== view.baseAddress) change({ baseAddress: address.trim() }); }}
                onKeyDown={(e): void => { if (e.key === 'Enter') e.currentTarget.blur(); }}
              />
            </label>
            {view.baseAddress.startsWith('https://') && (
              <button
                className="sas-btn-secondary" data-testid="video-check-address" disabled={working || asked?.found === 'asking' || address.trim() !== view.baseAddress}
                title="Asks this address for each file, to see that it is there and that the music site may show it. Nothing is sent but the request."
                onClick={(): void => {
                  const of = view.baseAddress;
                  setAsked({ of, found: 'asking' });
                  void api.checkAddress().then(
                    (reply) => { if (reply.ok && reply.data) setAsked({ of, found: reply.data }); else { setAsked(null); setError(reply.ok ? 'The address could not be asked.' : reply.error); } },
                    (thrown) => { setAsked(null); setError(thrown instanceof Error ? thrown.message : String(thrown)); },
                  );
                }}
              >{asked?.found === 'asking' ? 'Asking…' : 'Check the address'}</button>
            )}
            <label>
              <span className={LABEL}>From scene to scene</span>
              <select className={INPUT} data-testid="video-join" value={view.storyboard.joinStyle} disabled={working} onChange={(e): void => change({ joinStyle: e.target.value as SongVisualsChange['joinStyle'] })}>
                <option value="dissolve">dissolve</option>
                <option value="cut">cut</option>
              </select>
            </label>
            <button className="sas-btn-secondary" data-testid="video-reveal" onClick={(): void => void api.revealFolder().then((reply) => { if (!reply.ok) setError(reply.error); })}>Show the {files} files</button>
          </div>
        )}
        {withPictures && asked && asked.found !== 'asking' && asked.of === view.baseAddress && (
          <p className={`text-[11px] mt-2 max-w-prose ${asked.found.ok ? 'text-sas-accent' : 'text-sas-danger'}`} role="status" data-ok={asked.found.ok} data-testid="video-address-check">
            {asked.found.words}
          </p>
        )}
        {withPictures && (
          <p className="text-[11px] text-sas-muted mt-2 max-w-prose" data-testid="video-address-help">
            {view.baseAddress
              ? 'Put the files at this address before you publish the song. The song file names them; it does not hold them.'
              : 'Until you say where the files will stand, the song is exported and published without its pictures.'}
          </p>
        )}
      </section>
      {view.rows.length === 0 ? (
        <p className="text-xs text-sas-muted px-6 py-4" data-testid="video-no-scenes">Arrange the song first: its scenes are listed here.</p>
      ) : (
        <ul className="mx-3 mb-3 rounded border border-sas-border" data-testid="video-rows">
          {view.rows.map((row) => (
            <Row
              key={row.sceneId} api={api} row={row} busy={working}
              filmMs={row.clip ? (view.storyboard.films[row.clip.film]?.durationMs ?? 0) : 0}
              own={row.clip !== null && row.clip.film !== 'film'}
              onClip={(sceneId, clip): void => change({}, [sceneId, clip])}
              onOwn={(sceneId): void => void choose(sceneId)}
              onDropped={(sceneId, file): void => dropped(file, sceneId)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

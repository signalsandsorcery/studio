/**
 * Phone UX design harness (S-197, D-084..D-086) — DEV ONLY, not shipped. The
 * real ArrangerTimeline at phone sizes, with MOCKS of the new phone pieces
 * (top bar + sync chip, the action rail, the long-press track menu, the
 * palette side sheet, the rotate overlay) so the design can be screenshot at
 * iPhone / Android sizes before anything is built. `?screen=` picks a screen;
 * `?safe=ios` simulates the iPhone's landscape safe areas (notch sides, home
 * indicator).
 */
import { StrictMode, useMemo, type CSSProperties, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyOps, restoreTrackOps, type ArrangementDoc, type Op, type SceneCatalog, type TrackId } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, buildTimelineModel, DEFAULT_THEME, type ArrangerLoop } from '../src';
import catalog from '../../contract/fixtures/literal/catalog-fx.json';
import treatments from '../../contract/fixtures/literal/treatments/ops.json';

const CATALOG = catalog as SceneCatalog;
const T = DEFAULT_THEME;
const params = new URLSearchParams(location.search);
const SCREEN = params.get('screen') ?? 'timeline';
const SAFE = params.get('safe') === 'ios' ? { left: 47, right: 47, bottom: 21 } : { left: 0, right: 0, bottom: 0 };

const doc: ArrangementDoc = (() => {
  const base = applyOps(null, treatments as Op[]).doc!;
  // A row the user has edited (so "Restore" is live) and one muted row.
  return applyOps(base, [{ op: 'set_track_mute', trackId: 't_a_crash' as TrackId, muted: true }], { catalog: CATALOG }).doc ?? base;
})();

/** Phone geometry: rows and strip are touch targets (≥ 44 px on coarse pointers). */
const PHONE_THEME = { rowHeight: 44, groupHeight: 26, rulerHeight: 26, stripHeight: 40, gutterWidth: 96 };

const chip = (bg: string, fg: string): CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  height: 28,
  padding: '0 10px',
  borderRadius: 14,
  background: bg,
  color: fg,
  fontSize: 12,
  fontWeight: 600,
  whiteSpace: 'nowrap',
});

type SyncState = 'synced' | 'syncing' | 'offline' | 'attention';
function SyncChip({ state }: { state: SyncState }): JSX.Element {
  const c = {
    synced: { dot: T.fresh, text: 'Synced', bg: 'rgba(59,174,142,0.16)', fg: T.text },
    syncing: { dot: T.rendering, text: 'Syncing…', bg: 'rgba(106,168,242,0.16)', fg: T.text },
    offline: { dot: T.stale, text: 'Offline · saved, will sync', bg: 'rgba(255,179,71,0.16)', fg: T.text },
    attention: { dot: '#ff6b6b', text: 'Needs attention · bell1 not uploaded', bg: 'rgba(255,107,107,0.18)', fg: T.textStrong },
  }[state];
  return (
    <span style={chip(c.bg, c.fg)}>
      <span style={{ width: 8, height: 8, borderRadius: 4, background: c.dot }} />
      {c.text}
    </span>
  );
}

const iconBtn = (active = false): CSSProperties => ({
  minWidth: 44,
  height: 44,
  padding: '0 8px',
  border: 'none',
  borderRadius: 10,
  background: active ? T.selection : 'transparent',
  color: active ? T.textStrong : T.text,
  font: 'inherit',
  fontSize: 18,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
});

function TopBar({ sync, playing }: { sync: SyncState; playing?: boolean }): JSX.Element {
  return (
    <div style={{ height: 44, display: 'flex', alignItems: 'center', gap: 6, padding: `0 ${8 + SAFE.right}px 0 ${8 + SAFE.left}px`, background: T.surface, borderBottom: `1px solid ${T.boundary}`, flex: 'none' }}>
      <button style={iconBtn()} aria-label="Back">‹</button>
      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <strong style={{ color: T.textStrong, fontSize: 14, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Album mix</strong>
      </div>
      <SyncChip state={sync} />
      <span style={{ flex: 1 }} />
      <button style={{ ...iconBtn(true), background: T.accent, color: T.background, minWidth: 52 }} aria-label={playing ? 'Pause' : 'Play'}>{playing ? '❚❚' : '▶'}</button>
      <span style={{ fontFamily: T.monoFontFamily, fontSize: 13, color: T.textStrong, minWidth: 70, textAlign: 'center' }}>{playing ? '5.3 · 0:09.1' : '1.1 · 0:00.0'}</span>
      <span style={{ ...chip('transparent', T.textMuted), border: `1px solid ${T.boundary}` }}>Live · plays your edits</span>
      <button style={iconBtn()} aria-label="Undo">↶</button>
      <button style={iconBtn()} aria-label="Redo">↷</button>
      <button style={iconBtn()} aria-label="More">⋯</button>
    </div>
  );
}

function RailButton({ icon, label, disabled }: { icon: string; label: string; disabled?: boolean }): JSX.Element {
  return (
    <button style={{ ...iconBtn(), flexDirection: 'column', gap: 1, height: 52, width: 64, fontSize: 18, opacity: disabled ? 0.35 : 1 }} aria-label={label}>
      <span>{icon}</span>
      <span style={{ fontSize: 10, color: T.textMuted }}>{label}</span>
    </button>
  );
}

/** The action rail (right edge): contextual to the selection — the touch path for ⌘E/⌘J/⌘C/⌘V/⌘D/Delete/L. */
function ActionRail({ selection }: { selection: boolean }): JSX.Element {
  return (
    <div style={{ width: 68, flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, padding: `6px ${SAFE.right}px ${6 + SAFE.bottom}px 0`, background: T.surface, borderLeft: `1px solid ${T.boundary}`, overflowY: 'auto' }}>
      {selection ? (
        <>
          <RailButton icon="✂︎" label="Split" />
          <RailButton icon="⊕" label="Join" disabled />
          <RailButton icon="⧉" label="Copy" />
          <RailButton icon="⎘" label="Paste" />
          <RailButton icon="⿻" label="Duplicate" />
          <RailButton icon="⟲" label="Loop this" />
          <RailButton icon="🗑" label="Delete" />
        </>
      ) : (
        <>
          <RailButton icon="⬚" label="Select" />
          <RailButton icon="✎" label="Draw" />
          <RailButton icon="＋" label="Add" />
          <RailButton icon="⟲" label="Loop" />
          <RailButton icon="⤢" label="Fit" />
        </>
      )}
    </div>
  );
}

function Timeline({ loop, region, playhead }: { loop: ArrangerLoop; region?: boolean; playhead?: number }): JSX.Element {
  return (
    <ArrangerTimeline
      doc={doc}
      catalog={CATALOG}
      onOps={() => undefined}
      zoom={6}
      theme={PHONE_THEME}
      showPalette={false}
      capabilities={{ treatments: true }}
      tempo={{ bpm: 120, sampleRate: 48000 }}
      loop={loop}
      onLoopChange={() => undefined}
      playheadBeat={playhead ?? null}
      regionSelection={region ? { spans: [{ trackId: 't_a_kick' as TrackId, fromBar: 2, toBar: 4 }, { trackId: 't_a_bass' as TrackId, fromBar: 2, toBar: 4 }] } : null}
      onRegionSelectionChange={() => undefined}
      style={{ flex: 1, minHeight: 0, minWidth: 0 }}
    />
  );
}

/** The long-press track menu: a thumb-sized popover beside the row (the same items as right-click, plus M / S). */
function TrackMenu({ trackId }: { trackId: TrackId }): JSX.Element {
  const track = CATALOG.tracks.find((t) => t.id === trackId)!;
  const restorable = restoreTrackOps(doc, CATALOG, trackId).length > 0;
  const item: CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, height: 44, padding: '0 14px', border: 'none', background: 'transparent', color: T.textStrong, font: 'inherit', fontSize: 15, width: '100%', textAlign: 'left' };
  const toggle = (on: boolean, colour: string): CSSProperties => ({ ...iconBtn(on), flex: 1, height: 40, fontSize: 14, fontWeight: 700, border: `1px solid ${on ? colour : T.boundary}`, background: on ? colour : 'transparent', color: on ? T.background : T.text });
  return (
    <div style={{ position: 'absolute', left: SAFE.left + 100, top: 118, width: 280, background: T.surfaceRaised, border: `1px solid ${T.boundary}`, borderRadius: 14, boxShadow: '0 12px 32px rgba(0,0,0,0.5)', zIndex: 10, overflow: 'hidden' }}>
      <div style={{ padding: '10px 14px 8px', borderBottom: `1px solid ${T.boundary}` }}>
        <div style={{ color: T.textStrong, fontWeight: 700, fontSize: 15 }}>{track.name}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 2 }}>
          <span style={{ fontFamily: T.monoFontFamily, color: T.textMuted, fontSize: 12, userSelect: 'text' }}>{track.id}</span>
          <button style={{ ...chip('transparent', T.accent), border: `1px solid ${T.boundary}`, height: 26 }}>⧉ Copy ID</button>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 6, padding: '8px 10px' }}>
        <button style={toggle(false, T.mute)}>M Mute</button>
        <button style={toggle(false, T.solo)}>S Solo</button>
        <button style={toggle(false, T.solo)}>Solo alone</button>
      </div>
      <button style={item}>⧉ Copy track name</button>
      <button style={{ ...item, opacity: restorable ? 1 : 0.4 }}>↺ Restore {track.name}</button>
    </div>
  );
}

/** The palette as a side sheet (landscape): scenes, library, treatments; tap = append, drag = place. */
function PaletteSheet(): JSX.Element {
  const scene = (name: string, letter: string, ready: boolean): ReactNode => (
    <button key={name} style={{ ...iconBtn(), justifyContent: 'flex-start', width: '100%', height: 48, fontSize: 15, opacity: ready ? 1 : 0.4, border: `1px solid ${T.boundary}`, marginBottom: 6 }}>
      <strong style={{ color: T.textStrong, width: 18 }}>{letter}</strong> {name}
      {!ready && <span style={{ marginLeft: 'auto', fontSize: 11, color: T.stale }}>not uploaded yet</span>}
    </button>
  );
  const treat = (label: string, colour: string): ReactNode => (
    <span key={label} style={{ ...chip('transparent', T.textStrong), border: `1px solid ${colour}`, height: 36, borderRadius: 8, fontSize: 13 }}>{label}</span>
  );
  return (
    <div style={{ position: 'absolute', top: 44, right: 0, bottom: 0, width: 330, background: T.surfaceRaised, borderLeft: `1px solid ${T.boundary}`, boxShadow: '-12px 0 32px rgba(0,0,0,0.45)', zIndex: 10, padding: `10px ${14 + SAFE.right}px ${10 + SAFE.bottom}px 14px`, overflowY: 'auto', boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
        {['Scenes', 'Library', 'Treatments'].map((t, i) => (
          <span key={t} style={chip(i === 0 ? T.selection : 'transparent', i === 0 ? T.textStrong : T.textMuted)}>{t}</span>
        ))}
        <span style={{ flex: 1 }} />
        <button style={iconBtn()} aria-label="Close">✕</button>
      </div>
      <div style={{ fontSize: 11, color: T.textMuted, margin: '2px 0 8px' }}>Tap to add at the end · drag onto the timeline to place</div>
      {scene('verse', 'A', true)}
      {scene('chorus', 'B', true)}
      {scene('bridge', 'C', false)}
      <div style={{ fontSize: 11, color: T.textMuted, margin: '10px 0 6px' }}>Treatments</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {[['Roll ⅛', T.treatment], ['Stutter', T.treatment], ['Reverse', T.treatment], ['Gap', T.treatment], ['Tape stop', T.treatment], ['Crash wash', T.treatmentAdd], ['✦ impact1', T.treatmentAdd]].map(([l, c]) => treat(l, c))}
      </div>
    </div>
  );
}

function Landscape({ children, sync = 'synced', selection = false, playing = false, overlay }: { children: ReactNode; sync?: SyncState; selection?: boolean; playing?: boolean; overlay?: ReactNode }): JSX.Element {
  return (
    <div style={{ position: 'relative', height: '100%', display: 'flex', flexDirection: 'column', background: T.background }}>
      <TopBar sync={sync} playing={playing} />
      <div style={{ flex: 1, minHeight: 0, display: 'flex', paddingLeft: SAFE.left }}>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', paddingBottom: SAFE.bottom }}>{children}</div>
        <ActionRail selection={selection} />
      </div>
      {overlay}
    </div>
  );
}

function ListScreen(): JSX.Element {
  // One arrangement per project (S-105): the list is of projects, each with its arrangement.
  const card = (project: string, sub: string, sync: SyncState | null): ReactNode => (
    <div key={project} style={{ background: T.surface, border: `1px solid ${T.boundary}`, borderRadius: 14, padding: 14, marginBottom: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <strong style={{ color: T.textStrong, fontSize: 16 }}>{project}</strong>
        <span style={{ flex: 1 }} />
        {sync && <SyncChip state={sync} />}
      </div>
      <div style={{ color: T.textMuted, fontSize: 13, margin: '4px 0 12px' }}>{sub}</div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button style={{ ...iconBtn(true), background: T.accent, color: T.background, flex: 1, fontSize: 15, fontWeight: 700 }}>Arrange ⤢</button>
        <button style={{ ...iconBtn(), border: `1px solid ${T.boundary}`, flex: 1, fontSize: 15 }}>▶ Listen</button>
      </div>
    </div>
  );
  return (
    <div style={{ height: '100%', padding: '54px 16px 16px', boxSizing: 'border-box', background: T.background }}>
      <div style={{ color: T.textMuted, fontSize: 13 }}>Signals &amp; Sorcery</div>
      <h1 style={{ color: T.textStrong, fontSize: 26, margin: '4px 0 16px' }}>Your projects</h1>
      {card('Demo project', 'Album mix · 4 sections · 0:54 · desktop mix up to date', 'synced')}
      {card('Night drive', 'Arrangement · 6 sections · 2:10 · edited on your phone 2 h ago', 'offline')}
      <div style={{ color: T.textMuted, fontSize: 12, marginTop: 14 }}>Arranging opens in landscape — turn your phone sideways.</div>
    </div>
  );
}

function RotateOverlay(): JSX.Element {
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 18, background: T.background, textAlign: 'center', padding: 32, boxSizing: 'border-box' }}>
      <div style={{ fontSize: 64, transform: 'rotate(-90deg)', color: T.accent }}>▯</div>
      <div style={{ color: T.textStrong, fontSize: 20, fontWeight: 700 }}>Rotate your phone to arrange</div>
      <div style={{ color: T.textMuted, fontSize: 14, maxWidth: 280 }}>The timeline needs the width. Your arrangement is saved and synced.</div>
      <SyncChip state="synced" />
      <button style={{ ...iconBtn(), border: `1px solid ${T.boundary}`, fontSize: 15, padding: '0 18px' }}>‹ Back to arrangements</button>
    </div>
  );
}

function SyncSheet(): JSX.Element {
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: T.background }}>
      {(['synced', 'syncing', 'offline', 'attention'] as SyncState[]).map((s) => (
        <TopBar key={s} sync={s} />
      ))}
      <div style={{ padding: 16, color: T.textMuted, fontSize: 13, lineHeight: 1.5 }}>
        Always visible in the top bar. Tap the chip for details: what's pending, the last sync, and (when it needs attention) the reason and the
        fix — e.g. "bell1's stems aren't uploaded yet — open the desktop app to upload them".
      </div>
    </div>
  );
}

function App(): JSX.Element {
  const total = useMemo(() => buildTimelineModel(doc, CATALOG).totalBeats, []);
  const whole: ArrangerLoop = { startBeat: 0, endBeat: total, enabled: true };
  switch (SCREEN) {
    case 'list':
      return <ListScreen />;
    case 'rotate':
      return <RotateOverlay />;
    case 'sync':
      return <SyncSheet />;
    case 'track-menu':
      return (
        <Landscape overlay={<TrackMenu trackId={'t_a_kick' as TrackId} />}>
          <Timeline loop={whole} />
        </Landscape>
      );
    case 'selection':
      return (
        <Landscape selection>
          <Timeline loop={whole} region />
        </Landscape>
      );
    case 'palette':
      return (
        <Landscape overlay={<PaletteSheet />}>
          <Timeline loop={whole} />
        </Landscape>
      );
    case 'loop':
      return (
        <Landscape sync="offline" playing>
          <Timeline loop={{ startBeat: 8, endBeat: 24, enabled: true }} playhead={17.2} />
        </Landscape>
      );
    default:
      return (
        <Landscape>
          <Timeline loop={whole} />
        </Landscape>
      );
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);

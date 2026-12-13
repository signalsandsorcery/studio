/**
 * E2E harness (S-197) — DEV ONLY, never built (vite builds index.html only;
 * tsc checks src/). The REAL phone shell (PhoneArranger + the shared editor
 * in its phone layout) over the paint fixture, with an in-memory host in
 * place of the gateway: ops apply locally, per-device undo records them, and
 * `window.__e2e` exposes what was sent and copied for mobile/e2e.mjs. One
 * history (S-199): `__e2e.remote(ops, device)` lands another device's batch
 * (the toast, the outline, its Undo), and the History sheet offers one older
 * version to restore.
 */
import { StrictMode, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { applyOps, replaceDocOps, type ArrangementContract, type ArrangementDoc, type Op, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { buildRowLayout, buildTimelineModel, cellCenter, type ArrangerFlash } from '@signalsandsorcery/arranger-ui';

import catalog from '../../contract/fixtures/literal/catalog.json';
import paint from '../../contract/fixtures/literal/paint/ops.json';
import paintContract from '../../contract/fixtures/literal/paint/contract.json';
import type { LiveEngine } from '../src/audio/engine';
import { useLivePlayback } from '../src/audio/useLivePlayback';
import { PhoneArranger } from '../src/components/PhoneArranger';
import { ShareLinkPanel } from '../src/components/ShareLinkPanel';
import { DeviceUndo } from '../src/lib/deviceUndo';
import { changedTargets, remoteChangeText, RemoteUndo } from '../src/lib/remoteChanges';
import { DEFAULT_PAGE_LOOP, loopSeconds, pageLoop, timelineLoop, type PageLoop } from '../src/lib/loopRegion';
import { usePhoneLayout } from '../src/lib/phoneLayout';
import { createPlaybackPositionStore } from '../src/lib/playbackPosition';
import '../src/styles.css';

const CATALOG = catalog as SceneCatalog;
const START: ArrangementDoc = applyOps(null, paint as Op[]).doc!;
const BPM = 120;

declare global {
  interface Window {
    __e2e: {
      ops: Array<{ label: string; ops: Op[] }>;
      copied: string[];
      cell?: (trackId: string, instanceIndex: number, bar: number) => { x: number; y: number };
      engine?: LiveEngine | null;
      position?: () => number;
      setLoop?: (startBeat: number, endBeat: number) => void;
      /** Another device's batch lands (S-199). */
      remote?: (ops: Op[], device: string) => void;
      doc?: () => ArrangementDoc;
    };
  }
}
window.__e2e = { ops: [], copied: [] };
/** A lane cell's centre in CLIENT coordinates (the phone theme at the starting zoom, 8 px a beat). */
window.__e2e.cell = (trackId: string, instanceIndex: number, bar: number) => {
  const model = buildTimelineModel(START, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 44, groupHeight: 26 });
  const at = cellCenter(model, layout, 8, trackId as never, { instanceIndex, bar });
  const lanes = document.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const rect = lanes.getBoundingClientRect();
  return { x: rect.left + at.x - lanes.scrollLeft, y: rect.top + at.y - lanes.scrollTop };
};
// What the editor copies (it uses the clipboard when the host has no onCopy).
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: { writeText: async (text: string) => void window.__e2e.copied.push(text) },
});

const CONTRACT = paintContract as unknown as ArrangementContract;

/** A 20 s mono sine WAV per stem (a different pitch each): real decodes, no network. */
function sineWav(hz: number, seconds = 20, rate = 48000): Blob {
  const n = seconds * rate;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const text = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, 'data');
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 8000), true);
  return new Blob([buf], { type: 'audio/wav' });
}
const STEM_SOURCES = {
  wav: Object.fromEntries(Object.values(CONTRACT.stem_refs).map((ref, i) => [ref.content_hash, URL.createObjectURL(sineWav(220 + i * 55))])),
};

const WEB_EDITS = {
  insert: true, library: true, copy: true, link: true, resize: true, delete: true, makeUnique: true, paint: true, trim: true, reorder: true, takes: true, move: true,
  fade: true, label: true, treatments: true, mute: true, restore: true, loop: true, gain: false, newLayers: false,
} as const;

/** The one older version the History sheet offers: the first section relabelled, the kick muted. */
const OLDER: ArrangementDoc = applyOps(START, [
  { op: 'set_instance_label', instanceId: Object.keys(START.instances).sort()[0] as never, label: 'Cold open' },
  { op: 'set_track_mute', trackId: 't_a_kick' as never, muted: true },
]).doc!;
const VERSIONS = [
  { draft_id: 'd9', first_draft_id: 'd7', count: 3, client_kind: 'web', device_label: 'iPhone', started_at: '', ended_at: '', label: 'iPhone · 14:02' },
  { draft_id: 'd3', first_draft_id: 'd1', count: 2, client_kind: 'desktop', device_label: 'Mac', started_at: '', ended_at: '', label: 'Mac · 13:10' },
];

/** The share sheet (S-202) over an in-memory link: the real panel, opt-in / new link / off. */
function HarnessShare(): JSX.Element {
  const [token, setToken] = useState<string | null>(null);
  const next = useRef(1);
  return (
    <ShareLinkPanel
      layout="sheet"
      supported
      active={token !== null}
      url={token ? `${window.location.origin}/s/${token}` : null}
      deepLink={`${window.location.origin}/p/p1/arrangement`}
      busy={false}
      error={null}
      onCreate={() => setToken(`tok${next.current++}`)}
      onRevoke={() => setToken(null)}
    />
  );
}

function Harness(): JSX.Element {
  const [doc, setDoc] = useState(START);
  const docRef = useRef(doc);
  docRef.current = doc;
  const undo = useRef(new DeviceUndo());
  const [, bump] = useState(0);
  const { portrait } = usePhoneLayout();
  const positionStore = useMemo(() => createPlaybackPositionStore(), []);
  const beatStore = useMemo(
    () => ({ get: () => (positionStore.get() * BPM) / 60, subscribe: (fn: (b: number) => void) => positionStore.subscribe((s) => fn((s * BPM) / 60)) }),
    [positionStore]
  );
  const [loopState, setLoopState] = useState<PageLoop>(DEFAULT_PAGE_LOOP);
  const total = useMemo(() => buildTimelineModel(doc, CATALOG).totalBeats, [doc]);
  const timeline = timelineLoop(loopState, total);
  window.__e2e.setLoop = (startBeat: number, endBeat: number) => setLoopState(pageLoop({ startBeat, endBeat, enabled: true }, total));
  window.__e2e.position = () => positionStore.get();
  const live = useLivePlayback({
    enabled: true,
    doc,
    catalog: CATALOG,
    bpm: BPM,
    stemRefs: CONTRACT.stem_refs,
    sources: STEM_SOURCES,
    loop: timeline,
    positionStore,
    onEngine: (engine) => {
      window.__e2e.engine = engine;
    },
  });
  const send = (label: string, ops: Op[]): Op[] => {
    const r = applyOps(docRef.current, ops, { catalog: CATALOG });
    if (!r.doc) return [];
    docRef.current = r.doc;
    setDoc(r.doc);
    window.__e2e.ops.push({ label, ops: r.applied });
    return r.inverse;
  };
  // Another device's batch (S-199): applied, toasted, outlined; its Undo sends the inverse, field-filtered.
  const remoteUndo = useRef(new RemoteUndo());
  const [toast, setToast] = useState<{ key: number; text: string } | null>(null);
  const [flash, setFlash] = useState<ArrangerFlash | null>(null);
  window.__e2e.doc = () => docRef.current;
  window.__e2e.remote = (ops: Op[], device: string) => {
    const r = applyOps(docRef.current, ops, { catalog: CATALOG });
    if (!r.doc) return;
    docRef.current = r.doc;
    setDoc(r.doc);
    undo.current.remote(r.applied);
    remoteUndo.current.arm(r.inverse);
    setToast((t) => ({ key: (t?.key ?? 0) + 1, text: remoteChangeText(r.applied.length, { client_kind: 'desktop', device_label: device }) }));
    setFlash((f) => ({ ...changedTargets(r.applied, r.doc!), key: Number(f?.key ?? 0) + 1 }));
  };
  const step = (direction: 'undo' | 'redo'): void => {
    const next = direction === 'undo' ? undo.current.undo() : undo.current.redo();
    if (!next) return;
    const inverse = send(next.title, next.ops);
    if (direction === 'undo') undo.current.undone(next.label, inverse);
    else undo.current.redone(next.label, inverse);
    bump((n) => n + 1);
  };
  return (
    <PhoneArranger
      projectId="p1"
      title="Album mix"
      doc={doc}
      catalog={CATALOG}
      bpm={BPM}
      draft={undefined}
      positionStore={positionStore}
      beatStore={beatStore}
      timeline={timeline}
      loop={loopSeconds(timeline, BPM)}
      onLoopChange={(next) => setLoopState(pageLoop(next, total))}
      onSeek={(beat) => {
        positionStore.set((beat * 60) / BPM);
        live.seek(beat);
      }}
      live={live}
      canEdit
      capabilities={WEB_EDITS}
      onOps={(ops, label) => {
        remoteUndo.current.touched(ops);
        undo.current.record(label, send(label, ops));
        bump((n) => n + 1);
      }}
      sync={{ state: 'synced', text: 'Synced' }}
      notes={[]}
      portrait={portrait}
      undo={{ canUndo: undo.current.canUndo(), canRedo: undo.current.canRedo(), onUndo: () => step('undo'), onRedo: () => step('redo') }}
      remote={
        toast
          ? {
              text: toast.text,
              key: toast.key,
              onDismiss: () => setToast(null),
              onUndo: () => {
                const { ops } = remoteUndo.current.take();
                if (ops.length > 0) undo.current.record('Undo changes from your Mac', send('Undo changes from your Mac', ops));
                setToast(null);
                bump((n) => n + 1);
              },
            }
          : null
      }
      flash={flash}
      share={<HarnessShare />}
      versions={{
        versions: VERSIONS,
        loading: false,
        error: null,
        headDraftId: 'd9',
        canRestore: true,
        restoring: null,
        onRestore: (v) => {
          const ops = replaceDocOps(docRef.current, OLDER, { trackStates: true });
          if (ops.length === 0) return;
          remoteUndo.current.touched(ops);
          undo.current.record(`Restore ${v.label}`, send(`Restore ${v.label}`, ops));
          setFlash((f) => ({ ...changedTargets(ops, docRef.current), key: Number(f?.key ?? 0) + 1 }));
          bump((n) => n + 1);
        },
      }}
    />
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MemoryRouter>
      <Harness />
    </MemoryRouter>
  </StrictMode>
);

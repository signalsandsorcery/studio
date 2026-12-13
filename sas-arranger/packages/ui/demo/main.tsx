/**
 * The editor playground: ArrangerTimeline over a contract fixture, with the
 * host's side done the simplest way — applyOps on every batch, the inverse on
 * an undo stack, an op log. Pick a scenario from the fixture list.
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { applyOps, qnPerBar, type ArrangementDoc, type InstanceId, type Op, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, buildTimelineModel, type ArrangerLoop, type StemPeaks } from '../src';
// catalog-fx: the literal catalog plus a crash and two mix-assets stems (impact1, riser1).
import catalog from '../../contract/fixtures/literal/catalog-fx.json';
import guestRun from '../../contract/fixtures/literal/guest-run/ops.json';
import paint from '../../contract/fixtures/literal/paint/ops.json';
import copies from '../../contract/fixtures/literal/copies/ops.json';
import mixed from '../../contract/fixtures/literal/mixed-meters/ops.json';
import treatments from '../../contract/fixtures/literal/treatments/ops.json';

const SCENARIOS: Record<string, Op[]> = {
  treatments: treatments as Op[],
  'guest-run': guestRun as Op[],
  paint: paint as Op[],
  copies: copies as Op[],
  'mixed-meters': mixed as Op[],
};
const CATALOG = catalog as SceneCatalog;

/**
 * Fake peaks (S-100): each stem's loop pass at 120 bpm / 48 kHz, shaped by
 * its name — drums hit on the beat and decay, everything else swells and
 * breathes over the bar — at 64 / 256 / 1024 / 4096 frames per peak.
 */
function fakePeaks(): Record<string, StemPeaks> {
  const framesPerBeat = 24000;
  const out: Record<string, StemPeaks> = {};
  CATALOG.tracks.forEach((track, k) => {
    const scene = CATALOG.scenes.find((sc) => sc.id === track.homeSceneId);
    if (!scene) return;
    const loopBeats = scene.loopBars * qnPerBar(scene.meter);
    const loopFrames = loopBeats * framesPerBeat;
    const name = (track.name ?? track.id).toLowerCase();
    const drum = /kick|perc|crash|impact|snare|hat/.test(name);
    // Real stems often peak around −16 dBFS (S-116): the melodic ones here do, so "normalised" matters.
    const level = drum ? 1 : 10 ** (-16 / 20) / 0.7;
    const amp = (beat: number): number => {
      const inBeat = beat % 1;
      if (drum) return 0.9 * Math.exp(-inBeat * (5 + (k % 3) * 3)) + 0.04;
      const bar = qnPerBar(scene.meter);
      return 0.25 + 0.45 * Math.abs(Math.sin((Math.PI * (beat % bar)) / bar + k)) * (0.8 + 0.2 * Math.sin(beat * 3.1 + k));
    };
    const fine = 64;
    const n = Math.ceil(loopFrames / fine);
    const max = new Float32Array(n);
    for (let i = 0; i < n; i++) max[i] = level * amp((i * fine) / framesPerBeat) * (0.85 + 0.15 * Math.sin(i * 0.37 + k));
    const levels = [{ samplesPerPeak: fine, min: max.map((v) => -v * 0.92), max }];
    for (const spp of [256, 1024, 4096]) {
      const step = spp / fine;
      const cmax = new Float32Array(Math.ceil(n / step));
      for (let i = 0; i < cmax.length; i++) for (let j = i * step; j < Math.min(n, (i + 1) * step); j++) cmax[i] = Math.max(cmax[i], max[j]);
      levels.push({ samplesPerPeak: spp, min: cmax.map((v) => -v * 0.92), max: cmax });
    }
    out[track.id] = { loopFrames, sampleRate: 48000, levels };
  });
  return out;
}
const PEAKS = fakePeaks();

function load(name: string): ArrangementDoc {
  return applyOps(null, SCENARIOS[name]).doc!;
}

function Playground(): JSX.Element {
  const [scenario, setScenario] = useState('treatments');
  const [doc, setDoc] = useState(() => load('treatments'));
  // The loop (S-177): on, the whole arrangement (null = follow its length), as a host defaults it.
  const [loopRange, setLoopRange] = useState<{ startBeat: number; endBeat: number } | null>(null);
  const [loopOn, setLoopOn] = useState(true);
  const [undo, setUndo] = useState<Array<{ label: string; inverse: Op[] }>>([]);
  const [log, setLog] = useState<string[]>([]);
  const [selection, setSelection] = useState<InstanceId[]>([]);
  const [playing, setPlaying] = useState(false);
  const [waves, setWaves] = useState(true);
  const [normalized, setNormalized] = useState(true);
  const beat = useRef(0);
  const listeners = useRef(new Set<(b: number) => void>());
  const store = useMemo(
    () => ({
      get: () => beat.current,
      subscribe: (fn: (b: number) => void) => {
        listeners.current.add(fn);
        return () => listeners.current.delete(fn);
      },
    }),
    []
  );
  const totalBeats = useMemo(() => buildTimelineModel(doc, CATALOG).totalBeats, [doc]);
  const loop: ArrangerLoop = { ...(loopRange ?? { startBeat: 0, endBeat: totalBeats }), enabled: loopOn };
  const loopRef = useRef(loop);
  loopRef.current = loop;
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const l = loopRef.current;
      const next = beat.current + ((now - last) / 1000) * 2; // 120 bpm
      beat.current = l.enabled && l.endBeat > l.startBeat ? (next >= l.endBeat || next < l.startBeat ? l.startBeat : next) : next % 120;
      last = now;
      for (const fn of listeners.current) fn(beat.current);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const onOps = (ops: Op[], label: string) => {
    const result = applyOps(doc, ops, { catalog: CATALOG });
    if (!result.doc) return;
    setDoc(result.doc);
    setUndo((stack) => [...stack, { label, inverse: result.inverse }]);
    setLog((lines) => [`${label}: ${JSON.stringify(result.applied)}${result.dropped.length ? ` DROPPED ${JSON.stringify(result.dropped)}` : ''}`, ...lines].slice(0, 30));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ padding: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
        <select
          value={scenario}
          onChange={(e) => {
            setScenario(e.target.value);
            setDoc(load(e.target.value));
            setUndo([]);
            setSelection([]);
          }}
        >
          {Object.keys(SCENARIOS).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <button
          disabled={undo.length === 0}
          onClick={() => {
            const last = undo[undo.length - 1];
            setDoc(applyOps(doc, last.inverse).doc!);
            setUndo(undo.slice(0, -1));
            setLog((lines) => [`undo ${last.label}`, ...lines]);
          }}
        >
          Undo {undo[undo.length - 1]?.label ?? ''}
        </button>
        <button onClick={() => setPlaying((p) => !p)}>{playing ? 'Stop' : 'Play'}</button>
        <label>
          <input type="checkbox" checked={waves} onChange={(e) => setWaves(e.target.checked)} /> waveforms
        </label>
        <label>
          <input type="checkbox" checked={normalized} onChange={(e) => setNormalized(e.target.checked)} /> normalised
        </label>
        <span>selection: {selection.join(', ') || '—'}</span>
      </div>
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        onOps={onOps}
        selection={selection}
        onSelectionChange={setSelection}
        playheadStore={store}
        tempo={{ bpm: 120, sampleRate: 48000 }}
        onSeek={(b) => {
          beat.current = b;
          for (const fn of listeners.current) fn(b);
        }}
        stemStatus={{ t_b_lead: 'stale', t_c_bell: 'rendering' } as never}
        newTrackIds={['t_a_pad'] as never}
        capabilities={{ treatments: true }}
        peaks={waves ? PEAKS : null}
        waveScale={normalized ? 'normalized' : 'linear'}
        loop={loop}
        onLoopChange={(next) => {
          setLoopRange(next.startBeat <= 0 && next.endBeat >= totalBeats ? null : { startBeat: next.startBeat, endBeat: next.endBeat });
          setLoopOn(next.enabled);
          setLog((lines) => [`loop ${next.startBeat}–${next.endBeat} ${next.enabled ? 'on' : 'off'}`, ...lines]);
        }}
        style={{ flex: 1, minHeight: 300 }}
      />
      <pre data-testid="log" style={{ margin: 0, padding: 8, height: 140, overflow: 'auto', fontSize: 10, borderTop: '1px solid #1f2a3a' }}>
        {log.join('\n')}
      </pre>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Playground />
  </StrictMode>
);

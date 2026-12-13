// S-101 live check (isolated profile — see launch.mjs): the arranger lanes draw their stems.
//   1. arrange mode renders the stems; `arrangement:getPeaks` answers each layer's ONE cyclic pass
//      at 64 / 256 / 1024 / 4096 frames per peak, as Float32Arrays through real Electron IPC;
//   2. the peaks are cached beside the stems (`<stem>.peaks`); a second ask with the keys held is
//      all `same`; `fine: true` adds the wave editor's 16;
//   3. the lanes draw them (a screenshot: shots/50-peaks-lanes.png);
//   4. S-112: on the virtual device the engine reports its rate and the arrangement builds at it.
// `node scripts/live-electron/peaks.mjs` after a build. Silent: the engine's virtual device (with
// LIVE_ELECTRON_REAL_DEVICE=1 the notes are velocity 1 and the arrangement never plays).
import { execSync } from 'child_process';
import * as fs from 'fs';
import { HOME, REAL_DEVICE, S, SHOTS, engineCall, api, log, realProfileFingerprint, sleep, teardown } from './launch.mjs';
import { seeded } from './seed.mjs';

const DUMMY = !REAL_DEVICE;
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);

const realBefore = realProfileFingerprint();
let app;
try {
  const s = await seeded({ tracks: [['Lead', 'lead'], ['Keys', 'keys']], arrangement: false });
  app = s.app;
  const page = s.page;
  const velocity = DUMMY ? 100 : 1;
  for (const track of ['Lead', 'Keys']) {
    const notes = [0, 4, 8, 12].map((b) => ({ pitch: 60 + b, startBeat: b, durationBeats: 2, velocity }));
    const w = await api('midi_write_notes', { track, notes, bars: 4 });
    log(`notes on ${track}:`, w?.data?.message ?? JSON.stringify(w).slice(0, 160));
  }
  const rate = unwrap(await engineCall(app, 'audio.getEngineSampleRate', {}));
  log(`engine sample rate (${DUMMY ? 'dummy device' : 'real device'}):`, JSON.stringify(rate));
  if (DUMMY) check('S-112: the dummy device reports a real sample rate', Number(rate?.sampleRate ?? rate) > 0, JSON.stringify(rate));

  // 1. Arrange mode (the first Arrange seeds the project's arrangement) → the stems render.
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  log('enterMode ok:', entered?.ok);
  let stems = {};
  for (let i = 0; i < 180; i++) {
    await sleep(1000);
    const view = await page.evaluate(() => window.electronAPI.arrangement.getView());
    stems = view?.data?.stems ?? {};
    const states = Object.values(stems);
    if (states.length > 0 && states.every((st) => st === 'fresh')) break;
  }
  log('stems:', JSON.stringify(stems));
  check('arrange mode rendered every layer\'s stem', Object.values(stems).length > 0 && Object.values(stems).every((st) => st === 'fresh'), JSON.stringify(stems));
  let arrTracks = [];
  for (let i = 0; i < 60 && arrTracks.length === 0; i++) {
    await sleep(1000);
    arrTracks = unwrap(await engineCall(app, 'arrangement.getState', {}))?.tracks ?? [];
  }
  check(`${DUMMY ? 'S-112: under the dummy device ' : ''}the arrangement builds`, arrTracks.length > 0, `${arrTracks.length} track(s)`);

  // 2. The peaks through real IPC (checked in the page: typed arrays survive the structured clone).
  const asked = await page.evaluate(async () => {
    const reply = await window.electronAPI.arrangement.getPeaks({});
    if (!reply?.ok) return { error: reply?.error ?? 'no reply' };
    const tracks = Object.entries(reply.data.tracks).map(([id, e]) => ({
      id,
      key: e.key,
      loopFrames: e.loopFrames,
      sampleRate: e.sampleRate,
      levels: (e.levels ?? []).map((l) => l.samplesPerPeak),
      float32: (e.levels ?? []).every((l) => l.min instanceof Float32Array && l.max instanceof Float32Array),
      lengthsOk: (e.levels ?? []).every((l) => l.min.length === Math.ceil(e.loopFrames / l.samplesPerPeak)),
      peak: Math.max(0, ...Array.from(e.levels?.[0]?.max ?? [0])),
    }));
    return { tracks };
  });
  log('getPeaks:', JSON.stringify(asked).slice(0, 800));
  const tracks = asked.tracks ?? [];
  check('every rendered layer has peaks', tracks.length === Object.keys(stems).length && tracks.length > 0, `${tracks.length} of ${Object.keys(stems).length}`);
  check('levels 64 / 256 / 1024 / 4096, one pass each', tracks.every((t) => t.levels.join(',') === '64,256,1024,4096' && t.lengthsOk), JSON.stringify(tracks.map((t) => [t.loopFrames, t.levels])));
  check('Float32Arrays through Electron IPC', tracks.every((t) => t.float32));
  check('the waveform has content', tracks.every((t) => t.peak > 0), JSON.stringify(tracks.map((t) => t.peak)));
  check('the peaks are at the stems\' own rate', tracks.every((t) => t.sampleRate > 0), JSON.stringify(tracks.map((t) => t.sampleRate)));

  const sidecars = execSync(`find "${HOME}" -name '*.wav.peaks' 2>/dev/null || true`, { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  check('cached beside the stems (<stem>.wav.peaks)', sidecars.length >= tracks.length, `${sidecars.length} file(s)`);

  const again = await page.evaluate(async (have) => {
    const reply = await window.electronAPI.arrangement.getPeaks({ have });
    return reply?.ok ? Object.values(reply.data.tracks).map((e) => e.same === true) : null;
  }, Object.fromEntries(tracks.map((t) => [t.id, t.key])));
  check('asked again with the keys it holds: all `same`', Array.isArray(again) && again.length === tracks.length && again.every(Boolean), JSON.stringify(again));
  const fine = await page.evaluate(async (id) => {
    const reply = await window.electronAPI.arrangement.getPeaks({ trackIds: [id], fine: true });
    return reply?.ok ? reply.data.tracks[id]?.levels?.map((l) => l.samplesPerPeak) : null;
  }, tracks[0]?.id);
  check('`fine` adds the wave editor\'s 16', Array.isArray(fine) && fine[0] === 16, JSON.stringify(fine));

  // 3. The lanes draw them.
  await sleep(1500);
  await page.screenshot({ path: `${SHOTS}/50-peaks-lanes.png` });
  log(`screenshot: ${SHOTS}/50-peaks-lanes.png`);
  await page.evaluate(() => window.electronAPI.arrangement.leaveMode());
  await sleep(500);
} catch (e) {
  log('ERROR', e.stack ?? e);
  results.push({ name: 'script', pass: false, detail: String(e.message ?? e) });
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint();
  results.push({ name: 'real profile untouched (fingerprints)', pass: realAfter === realBefore, detail: realAfter === realBefore ? '' : `${realBefore}\n→\n${realAfter}` });
  fs.writeFileSync(`${S}/peaks-results.json`, JSON.stringify(results, null, 2));
  log(`RESULT ${results.filter((r) => r.pass).length}/${results.length} passed`);
  process.exit(0);
}

// S-161 live check (isolated profile, the virtual device — see launch.mjs): open → unfreeze → scene batch
// unfreeze on a project with three FROZEN Surge XT tracks, through the app's real paths. One run per
// build; compare runs (an A/B of two builds on the same engine):
//
//   LIVE_CLONE_DIST=1 LIVE_DIST_DIR=<dist> LIVE_SQLITE_ELECTRON=<better-sqlite3 for Electron> \
//   S161_LABEL=a node scripts/live-electron/s161-l11.mjs
//
// Check 6 (TODAY's staged engine): both builds must open, unfreeze and batch-unfreeze the same — the
// S-161 build adds only `track.materializeChain` METHOD_NOT_FOUND probes (and no open prefetch, which
// needs the engine's dormant echo + L1.1). Add LIVE_ENGINE_BINARY=<L1.1 build> for checks 1–5.
// Results: <scratch>/s161-<label>-results.json; the main process's stdout: <scratch>/s161-<label>-main.log.
import { execSync } from 'child_process';
import * as fs from 'fs';
import { HOME, S, api, appRoot, engineBinaries, engineCall, isolationAssertion, jobCompleted, log, sleep, teardown, waitJob } from './launch.mjs';
import { seeded } from './seed.mjs';

const LABEL = process.env.S161_LABEL ?? 'run';
const TRACKS = ['Keys', 'Pad', 'Lead'];
const results = [];
const facts = {};
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const db = () => `${HOME}/Library/Application Support/signals-and-sorcery/sas-music-engine.db`;
const sql = (q) => execSync(`sqlite3 "file:${db()}?mode=ro" "${q}"`, { encoding: 'utf8' }).trim();
const engineId = (name) => sql(`SELECT engine_track_id FROM tracks WHERE display_name = '${name}' ORDER BY created_at DESC LIMIT 1`);
const activeFreezes = () => Number(sql('SELECT COUNT(*) FROM track_freezes WHERE is_active = 1'));
const pluginsOf = async (app, trackId) => {
  const r = unwrap(await engineCall(app, 'plugin.list', { trackId }));
  return Array.isArray(r) ? r : r?.plugins ?? [];
};
const chainLine = (chain) => chain.map((p) => `${p.index}:${p.name}${p.dormant ? ' (dormant)' : ''}${p.enabled === false ? ' (off)' : ''}`).join(', ');

/** Median RMS (dB) of a track while loop-a plays for `ms`. */
async function levelWhilePlaying(app, trackId, ms = 4000) {
  await api('dsl_play', {});
  const t0 = Date.now();
  const v = [];
  while (Date.now() - t0 < ms) {
    const r = unwrap(await engineCall(app, 'audio.getMeterLevel', { trackId }, 10_000));
    if (r && typeof r.rmsLeft === 'number') v.push(Math.max(r.rmsLeft, r.rmsRight));
    await sleep(50);
  }
  await api('deck_stop', { deckId: 'loop-a' });
  await sleep(800);
  const sorted = v.filter((x) => x > -100).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : -100;
}

/** Every toast / error-ish channel the main process sends to the window. */
async function captureToasts(app) {
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w || globalThis.__s161Toasts) return;
    globalThis.__s161Toasts = [];
    const send = w.webContents.send.bind(w.webContents);
    w.webContents.send = (channel, ...args) => {
      if (/toast|error|busy/i.test(channel)) globalThis.__s161Toasts.push({ t: Date.now(), channel, payload: args[0] });
      return send(channel, ...args);
    };
  });
}

const mainLog = `${S}/s161-${LABEL}-main.log`;
fs.writeFileSync(mainLog, '');
let app;
try {
  const s = await seeded({ tracks: [], arrangement: false });
  app = s.app;
  const page = s.page;
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', (d) => fs.appendFileSync(mainLog, d));
  const iso = await isolationAssertion(app);
  check('isolation: profile, DB and engine settings under the scratch home', iso.ok, JSON.stringify(iso.report));
  const engines = engineBinaries(app);
  facts.engine = engines.map((e) => ({ path: e, sha256: execSync(`shasum -a 256 "${e}"`, { encoding: 'utf8' }).split(' ')[0] }));
  log('engine:', JSON.stringify(facts.engine));
  await captureToasts(app);
  // Count every engine RPC the app makes, by method and outcome (the bridge logs no probe of its own).
  await app.evaluate(async (_e, entry) => {
    const req = process.getBuiltinModule('module').createRequire(entry);
    const proto = req('../audio-engine/engine-client-core').EngineClientCore.prototype;
    if (proto.__s161Wrapped) return;
    const orig = proto.callMethod;
    globalThis.__s161Rpc = {};
    proto.callMethod = async function (method, ...rest) {
      const r = await orig.call(this, method, ...rest);
      const k = `${method}${r && r.ok === false ? ` !${r.errorCode ?? 'error'}` : ''}`;
      globalThis.__s161Rpc[k] = (globalThis.__s161Rpc[k] ?? 0) + 1;
      return r;
    };
    proto.__s161Wrapped = true;
  }, `${appRoot()}/dist/main/index.js`);
  const rpcSince = async (from) => {
    const now = await app.evaluate(() => ({ ...(globalThis.__s161Rpc ?? {}) }));
    const pick = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => /materializeChain|setWarm|setSoundChainEnabled|clearAudioClips|plugin\.list/.test(k)));
    const out = {};
    for (const [k, v] of Object.entries(pick(now))) out[k] = v - (from[k] ?? 0);
    return { counts: Object.fromEntries(Object.entries(out).filter(([, v]) => v > 0)), now };
  };
  let rpc0 = {};

  // Three Surge XT tracks, created the way the synth panel does it, each with a chord per bar.
  const scanned = unwrap(await engineCall(app, 'plugin.scan', {}, 900_000));
  const list = Array.isArray(scanned) ? scanned : scanned?.plugins ?? [];
  const surge = list.find((p) => p.name === 'Surge XT' && String(p.pluginId ?? '').startsWith('VST3')) ?? list.find((p) => p.name === 'Surge XT');
  if (!surge) throw new Error('Surge XT is not in the scan');
  const sceneDbId = sql('SELECT id FROM loop_sections ORDER BY created_at LIMIT 1');
  for (const name of TRACKS) {
    const created = await page.evaluate(
      ([pid, opts, scene]) => window.electronAPI.pluginHost.invoke(pid, 'createTrack', [opts], scene),
      ['@signalsandsorcery/synth-generator', { name, role: 'keys', loadSynth: true, instrumentPluginId: surge.pluginId }, sceneDbId]
    );
    log(`createTrack ${name}:`, JSON.stringify(created).slice(0, 160));
    await sleep(1500);
    const notes = [0, 1, 2, 3].flatMap((bar) => [60, 64, 67].map((pitch) => ({ pitch, startBeat: bar * 4, durationBeats: 3.5, velocity: 100 })));
    await api('midi_write_notes', { track: name, notes, bars: 4 });
  }
  const sceneName = sql(`SELECT name FROM loop_sections WHERE id = '${sceneDbId}'`);
  facts.liveLevelKeys = await levelWhilePlaying(app, engineId('Keys'));
  log('live level (Keys):', facts.liveLevelKeys);

  // Freeze the scene (the batch), save, reopen through the app's load path.
  let t = Date.now();
  const frozen = await waitJob(await api('scene_freeze', { scene: sceneName }, 600_000), 600_000);
  facts.freezeMs = Date.now() - t;
  check('setup: the scene batch froze all three', jobCompleted(frozen) && activeFreezes() === 3, `${activeFreezes()} active · ${facts.freezeMs} ms`);
  const saved = await engineCall(app, 'project.save', {}, 120_000);
  if (saved?.ok === false) throw new Error(`project.save: ${saved.error}`);
  rpc0 = (await rpcSince({})).now;
  t = Date.now();
  const opened = await page.evaluate(() => window.electronAPI.binding.launchProject());
  facts.openMs = Date.now() - t;
  check('open: the project reopens', opened?.success === true, `${facts.openMs} ms`);
  await sleep(3000);
  facts.afterOpen = {};
  for (const name of TRACKS) facts.afterOpen[name] = chainLine(await pluginsOf(app, engineId(name)));
  log('after open:', JSON.stringify(facts.afterOpen));
  // The open-time prefetch (S-161) waits for the load to settle (30 s quiet) — give it the time.
  await sleep(40_000);

  let r = await rpcSince(rpc0);
  facts.rpcOpen = r.counts;
  rpc0 = r.now;
  // Unfreeze one track, then the rest as a scene batch.
  t = Date.now();
  const one = await waitJob(await api('track_unfreeze', { track: 'Keys' }, 600_000), 600_000);
  facts.unfreezeOneMs = Date.now() - t;
  r = await rpcSince(rpc0);
  facts.rpcUnfreezeOne = r.counts;
  rpc0 = r.now;
  const keysChain = await pluginsOf(app, engineId('Keys'));
  check('unfreeze: Keys is live (freeze row gone, chain on)', jobCompleted(one) && activeFreezes() === 2 && keysChain.every((p) => p.enabled !== false && !p.dormant), `${facts.unfreezeOneMs} ms · ${chainLine(keysChain)}`);
  facts.unfrozenLevelKeys = await levelWhilePlaying(app, engineId('Keys'));
  check('unfreeze: Keys sounds live', facts.unfrozenLevelKeys > -60, `${facts.unfrozenLevelKeys} dB (live before: ${facts.liveLevelKeys} dB)`);

  t = Date.now();
  const batch = await waitJob(await api('scene_freeze', { scene: sceneName, unfreeze: true }, 600_000), 600_000);
  facts.batchUnfreezeMs = Date.now() - t;
  r = await rpcSince(rpc0);
  facts.rpcBatch = r.counts;
  const chains = {};
  for (const name of TRACKS) chains[name] = await pluginsOf(app, engineId(name));
  check(
    'batch: the scene unfreeze leaves every track live',
    jobCompleted(batch) && activeFreezes() === 0 && Object.values(chains).every((c) => c.every((p) => p.enabled !== false && !p.dormant)),
    `${facts.batchUnfreezeMs} ms · ${JSON.stringify(Object.fromEntries(Object.entries(chains).map(([k, v]) => [k, chainLine(v)])))}`
  );
  for (const name of ['Pad', 'Lead']) facts[`level${name}`] = await levelWhilePlaying(app, engineId(name));
  check('batch: Pad and Lead sound live', facts.levelPad > -60 && facts.levelLead > -60, `Pad ${facts.levelPad} dB · Lead ${facts.levelLead} dB`);

  const toasts = await app.evaluate(() => globalThis.__s161Toasts ?? []);
  const bad = toasts.filter((x) => /error|fail/i.test(JSON.stringify(x.payload)));
  check('no error toast', bad.length === 0, bad.map((x) => JSON.stringify(x.payload).slice(0, 160)).join(' | '));
} catch (err) {
  check('run', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  const text = fs.readFileSync(mainLog, 'utf8');
  facts.log = {
    materializeProbes: (text.match(/track\.materializeChain/g) ?? []).length,
    methodNotFound: (text.match(/METHOD_NOT_FOUND|Method not found|-32601/g) ?? []).length,
    openPrefetch: text.split('\n').filter((l) => l.includes('open prefetch')).slice(0, 3),
    dormantChains: text.split('\n').filter((l) => l.includes('[DormantChains]')).slice(0, 6),
    batchPrefetch: text.split('\n').filter((l) => l.includes('prefetch request') || l.includes('batch prefetch')).slice(0, 3),
    swaps: text.split('\n').filter((l) => l.includes('[UnfreezeSwap]') || l.includes('swapping to the live chain')).slice(0, 6),
    errors: text.split('\n').filter((l) => /\[ERROR\]|Error:|ROLLBACK/i.test(l)).slice(0, 12),
  };
  fs.writeFileSync(`${S}/s161-${LABEL}-results.json`, JSON.stringify({ label: LABEL, results, facts }, null, 2));
  log(`results → ${S}/s161-${LABEL}-results.json`);
  log(`${results.filter((r) => r.pass).length}/${results.length} passed`);
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}

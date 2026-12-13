// S-106 live check (isolated profile — see launch.mjs). A bus plugin's setting changed OUTSIDE the
// app (as a knob turned in its own window: an engine param set, no panelBusChanged) reaches the Edit
// you hear next:
//   1. composition → arrangement when the plugin's editor window closes (pluginEditorClosed);
//   2. composition → arrangement at a D-039 handoff (arrange mode entered), no editor involved;
//   3. arrangement → composition: while the arrangement PLAYS, "edit FX" opens the ARRANGEMENT
//      instance; a knob there; a composition deck starts → the change reaches the composition + the
//      blob and the editor window moves to the composition.
// `node scripts/live-electron/bus-fx.mjs` after a build. Runs a plugin scan in the SCRATCH engine
// the first time (Surge XT Effects must be installed). The arrangement's short Play is kept silent:
// the engine runs on its virtual device (launch.mjs), and — belt and braces for
// LIVE_ELECTRON_REAL_DEVICE=1 — velocity-1 notes and the bus fader at −60 dB.
import { execSync } from 'child_process';
import * as fs from 'fs';
import { HOME, S, SHOTS, api, engineCall, log, realProfileFingerprint, sleep, teardown } from './launch.mjs';
import { seeded } from './seed.mjs';

const FX_NAME = process.env.LIVE_BUS_FX ?? 'Surge XT Effects';
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const sha8 = (s) => (typeof s === 'string' ? `${s.length}B` : String(s));

const realBefore = realProfileFingerprint();
let app;
try {
  const s = await seeded({ tracks: [['Lead', 'lead'], ['Keys', 'keys']], arrangement: false });
  app = s.app;
  const page = s.page;
  const sceneId = s.scene.name; // the DB uuid (scene_get_all's `name`)
  // Notes, so the layers have content: they render, and the arrangement routes them through the bus.
  for (const track of ['Lead', 'Keys']) {
    const notes = [0, 4, 8, 12].map((b) => ({ pitch: 60 + b, startBeat: b, durationBeats: 2, velocity: 1 })); // near-silent
    const w = await api('midi_write_notes', { track, notes, bars: 4 });
    log(`notes on ${track}:`, w?.data?.message ?? JSON.stringify(w).slice(0, 160));
  }

  // The panel that owns the seeded tracks (its bus is the one the arrangement's layers route through).
  const scratchDb = `${HOME}/Library/Application Support/signals-and-sorcery/sas-music-engine.db`;
  const sql = (q) => execSync(`sqlite3 "file:${scratchDb}?mode=ro" "${q}"`, { encoding: 'utf8' }).trim();
  const panel = sql(`SELECT plugin_id FROM tracks WHERE scene_id = '${sceneId}' AND plugin_id IS NOT NULL LIMIT 1`);
  if (!panel) throw new Error('the seeded tracks have no owning panel');
  // A real FX on that panel's bus (the first add scans plugins in the SCRATCH engine).
  log(`adding "${FX_NAME}" to the ${panel} bus (a scratch plugin scan may take a while)…`);
  const added = await api('dsl_bus_set_fx', { panel, action: 'add', fx: FX_NAME }, 600_000);
  log('add:', JSON.stringify(added).slice(0, 300));
  // The bus fader after the FX at −60 dB: the plugin still processes, the output is silent.
  const quiet = await api('dsl_bus_volume', { panel, volumeDb: -60 });
  log('bus fader:', quiet?.data?.message ?? JSON.stringify(quiet).slice(0, 160));
  const inspect = await api('dsl_bus_inspect', { panel });
  log('inspect:', JSON.stringify(inspect).slice(0, 600));

  // Find the bus folder and the FX's engine index.
  let buses = [];
  for (const id of [sceneId, String(s.scene.id)]) {
    const listed = unwrap(await engineCall(app, 'panelBus.list', { sceneId: id }));
    if (Array.isArray(listed) && listed.length > 0) {
      buses = listed;
      break;
    }
  }
  log('panelBus.list:', JSON.stringify(buses).slice(0, 400));
  const bus = (Array.isArray(buses) ? buses : []).find((b) => String(b.panelBusId).startsWith(`bus:${panel}:`));
  if (!bus) throw new Error('no panel bus in the scene');
  const folder = String(bus.engineFolderId);
  const chain = unwrap(await engineCall(app, 'panelBus.listFx', { panelBusId: bus.panelBusId })) ?? [];
  log('chain:', JSON.stringify(chain.map((p) => [p.index, p.name])));
  const fxEngine = chain.find((p) => String(p.name).includes('Surge') || String(p.name).includes(FX_NAME.split(' ')[0]));
  if (!fxEngine) throw new Error(`"${FX_NAME}" not on the bus`);
  const pluginId = String(bus.panelBusId).split(':')[1];
  const busKey = `${sceneId}|${pluginId}`;
  const userChain = chain.filter((p) => p.hasState !== false && !/Volume & Pan|Level Meter|Ducker/i.test(p.name));
  const fxIndex = userChain.findIndex((p) => p.index === fxEngine.index);
  log(`bus ${busKey} folder ${folder} fx "${fxEngine.name}" engine#${fxEngine.index} → fx#${fxIndex}`);

  // Arrange mode: stems render, then the arrangement builds the bus with its own FX instance (from the blob).
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  log('enterMode ok:', entered?.ok);
  let arrBuses = [];
  for (let i = 0; i < 120 && arrBuses.length === 0; i++) {
    await sleep(1000);
    arrBuses = unwrap(await engineCall(app, 'arrangement.getState', {}))?.buses ?? [];
  }
  log('arrangement buses:', JSON.stringify(arrBuses).slice(0, 300));
  if (arrBuses.length === 0) throw new Error('the arrangement never built a bus (stems did not render?)');
  const arrState = async () => unwrap(await engineCall(app, 'arrangement.getBusFxState', { busKey, fxIndex }))?.rawState ?? null;
  const compState = async () => unwrap(await engineCall(app, 'plugin.getRawState', { trackId: folder, pluginIndex: fxEngine.index }))?.state ?? null;
  // The panelBus blob in the SCRATCH DB (read-only).
  const blobState = () => {
    const out = execSync(
      `sqlite3 "file:${scratchDb}?mode=ro" "SELECT value FROM plugin_data WHERE plugin_id = '${pluginId}' AND scope_id = '${sceneId}' AND key = 'panelBus'"`,
      { encoding: 'utf8' }
    );
    return JSON.parse(out || 'null')?.fx?.[fxIndex]?.rawState ?? null;
  };
  /** S-110: the FX's Dry/Wet as the blob stores it. */
  const blobHost = () => {
    const out = execSync(
      `sqlite3 "file:${scratchDb}?mode=ro" "SELECT value FROM plugin_data WHERE plugin_id = '${pluginId}' AND scope_id = '${sceneId}' AND key = 'panelBus'"`,
      { encoding: 'utf8' }
    );
    return JSON.parse(out || 'null')?.fx?.[fxIndex]?.host ?? null;
  };
  const st = await engineCall(app, 'arrangement.getState', {});
  log('arrangement.getState:', JSON.stringify(st).slice(0, 500));
  log('getBusFxState raw:', JSON.stringify(await engineCall(app, 'arrangement.getBusFxState', { busKey, fxIndex })).slice(0, 200));
  const a0 = await arrState();
  const c0 = await compState();
  check('the arrangement instance is built with the composition’s state', !!a0 && a0 === c0, `arr ${sha8(a0)} comp ${sha8(c0)}`);

  // 1. "A knob in its window": set a parameter straight on the engine (the app never hears of it) —
  //    one the plugin serializes (some, e.g. Surge FX's "Dry Level", are host-only).
  const params = unwrap(await engineCall(app, 'plugin.listParameters', { trackId: folder, pluginIndex: fxEngine.index })) ?? [];
  const list = Array.isArray(params) ? params : [];
  let knob = null;
  let next = 0;
  for (const cand of list.slice(0, 12)) {
    if (typeof cand.currentValue !== 'number' || /bypass/i.test(cand.name ?? '')) continue;
    const value = cand.currentValue > 0.5 ? 0.1 : 0.9;
    await engineCall(app, 'plugin.setParameter', { trackId: folder, pluginIndex: fxEngine.index, paramIndex: cand.index, value });
    await sleep(300);
    if ((await compState()) !== c0) {
      knob = cand;
      next = value;
      break;
    }
  }
  if (!knob) throw new Error('no parameter changed the plugin state');
  const knobIndex = knob.index;
  const c1 = await compState();
  check('the composition instance changed (the knob) while the arrangement did not (yet)', c1 !== c0 && (await arrState()) === a0, `param "${knob.name}" → ${next}`);

  // …then the plugin's window closes: the engine emits pluginEditorClosed.
  await engineCall(app, 'plugin.showEditor', { trackId: folder, pluginIndex: fxEngine.index });
  await sleep(2000);
  await page.screenshot({ path: `${SHOTS}/40-bus-fx-editor-open.png` });
  await engineCall(app, 'plugin.hideEditor', { trackId: folder, pluginIndex: fxEngine.index });
  let a1 = null;
  for (let i = 0; i < 40 && a1 !== c1; i++) {
    await sleep(250);
    a1 = await arrState();
  }
  check('after the editor closes, the arrangement instance has the new setting', a1 === c1, `arr ${sha8(a1)} comp ${sha8(c1)}`);
  check('…and the panelBus blob (the one truth) has it too', blobState() === c1, sha8(blobState()));
  const mainLog = `${HOME}/Library/Application Support/signals-and-sorcery/logs/main.log`;
  const appLog = () => (fs.existsSync(mainLog) ? fs.readFileSync(mainLog, 'utf8').split('\n').filter((l) => /ArrangementMixSync\]|BusFxHandoff/.test(l)) : []);
  check('…by the editor-closed path (the app says so)', appLog().some((l) => l.includes('composition editor closed →')), appLog().slice(-1)[0] ?? '');

  // 2. A handoff with no editor: change again, leave + re-enter arrange mode.
  await page.evaluate(() => window.electronAPI.arrangement.leaveMode());
  await sleep(1500);
  const again = next > 0.5 ? 0.3 : 0.7;
  await engineCall(app, 'plugin.setParameter', { trackId: folder, pluginIndex: fxEngine.index, paramIndex: knobIndex, value: again });
  await sleep(500);
  const c2 = await compState();
  const t0 = Date.now();
  await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  const enterMs = Date.now() - t0;
  let a2 = null;
  for (let i = 0; i < 40 && a2 !== c2; i++) {
    await sleep(250);
    a2 = await arrState();
  }
  check('at the handoff (arrange mode entered) the arrangement instance has the newer setting', a2 === c2 && c2 !== c1, `arrange-mode entry took ${enterMs} ms`);
  check('…and the blob has it', blobState() === c2, sha8(blobState()));

  // 2b. S-110: Dry/Wet — the legacy engine's Wet Level (host param 1), OUTSIDE the plugin's chunk — reaches
  //     the arrangement instance and the blob at the next handoff (the S-106 live run lost it: S-109).
  await page.evaluate(() => window.electronAPI.arrangement.leaveMode());
  await sleep(1500);
  const wet = 0.35;
  await engineCall(app, 'plugin.setParameter', { trackId: folder, pluginIndex: fxEngine.index, paramIndex: 1, value: wet });
  await sleep(500);
  const compHost = unwrap(await engineCall(app, 'plugin.getRawState', { trackId: folder, pluginIndex: fxEngine.index }))?.host ?? null;
  log('composition host after the Wet Level change:', JSON.stringify(compHost));
  await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  let arrHost = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    arrHost = unwrap(await engineCall(app, 'arrangement.getBusFxState', { busKey, fxIndex }))?.host ?? null;
    if (arrHost && Math.abs(arrHost.wet - wet) < 1e-4) break;
  }
  const near = (h) => !!h && Math.abs(h.wet - wet) < 1e-4;
  check('S-110: a Wet Level change (outside the chunk) reaches the arrangement instance at the handoff', near(compHost) && near(arrHost), `comp ${JSON.stringify(compHost)} arr ${JSON.stringify(arrHost)}`);
  check('…and the blob keeps it (a rebuild restores it)', near(blobHost()), JSON.stringify(blobHost()));
  await page.screenshot({ path: `${SHOTS}/41-bus-fx-after-handoff.png` });
  // 3. The reverse direction: the arrangement plays (the virtual device — silent).
  const played = await page.evaluate(() => window.electronAPI.arrangement.play());
  log('arrangement play:', JSON.stringify(played).slice(0, 120));
  await sleep(1500);
  // "Edit FX" exactly as a panel asks for it — the host routes it to the playing Edit's instance.
  const opened = await page.evaluate(
    ([pid, sid, idx]) => window.electronAPI.pluginHost.invoke(pid, 'showPanelBusFxEditor', [sid, idx], sid),
    [panel, sceneId, fxEngine.index]
  );
  log('edit FX (while the arrangement plays):', String(JSON.stringify(opened) ?? 'ok').slice(0, 160));
  await sleep(1500);
  check('while the arrangement plays, "edit FX" opens the ARRANGEMENT instance', appLog().some((l) => l.includes('bus FX editor opened on the arrangement instance')), appLog().slice(-1)[0] ?? '');
  // A knob in that window (straight on the engine's arrangement instance; the app never hears of it).
  const cBefore = await compState();
  const aBefore = await arrState();
  let aKnob = null;
  for (const v of [0.15, 0.85, 0.5]) {
    await engineCall(app, 'arrangement.setBusFxParam', { busKey, fxIndex, paramIndex: knobIndex, value: v });
    await sleep(300);
    aKnob = await arrState();
    if (aKnob !== aBefore && aKnob !== cBefore) break;
  }
  check('the arrangement instance changed; the composition did not (yet)', aKnob !== aBefore && (await compState()) === cBefore, `arr ${sha8(aKnob)}`);
  // A composition deck starts (the UI's path: deck:play → prepareForPlayback → the handoff).
  const deck = await page.evaluate((sid) => window.electronAPI.deck.play('loop-a', sid, 'scene'), sceneId);
  log('deck play:', String(JSON.stringify(deck) ?? 'ok').slice(0, 160));
  let c3 = null;
  for (let i = 0; i < 40 && c3 !== aKnob; i++) {
    await sleep(250);
    c3 = await compState();
  }
  check('a composition start copies the arrangement’s change to the composition instance', c3 === aKnob, `comp ${sha8(c3)} arr ${sha8(aKnob)}`);
  check('…and to the blob', blobState() === aKnob, sha8(blobState()));
  check(
    '…and the editor window moved to the composition instance (the app says so)',
    appLog().some((l) => /arrangement → compose bus FX: 1 copied, 1 editor\(s\) moved/.test(l)),
    appLog().filter((l) => l.includes('arrangement → compose')).slice(-1)[0] ?? ''
  );
  await page.evaluate(() => window.electronAPI.deck.stopAll?.() ?? window.electronAPI.deck.stop?.('loop-a'));
  await sleep(500);

  // The common case: a handoff with nothing changed is digests only.
  await page.evaluate(() => window.electronAPI.arrangement.leaveMode());
  await sleep(1000);
  const t1 = Date.now();
  await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  log(`arrange-mode entry with nothing changed took ${Date.now() - t1} ms`);
  await sleep(500);
  log('app log:\n' + appLog().slice(-8).join('\n'));
} catch (e) {
  log('ERROR', e.stack ?? e);
  results.push({ name: 'script', pass: false, detail: String(e.message ?? e) });
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint();
  results.push({ name: 'real profile untouched (fingerprints)', pass: realAfter === realBefore, detail: realAfter === realBefore ? '' : `${realBefore}\n→\n${realAfter}` });
  fs.writeFileSync(`${S}/bus-fx-results.json`, JSON.stringify(results, null, 2));
  log(`RESULT ${results.filter((r) => r.pass).length}/${results.length} passed`);
  process.exit(0);
}

// S-122 live check (isolated profile, the virtual device — see launch.mjs): a track FX's Dry / Wet
// (the legacy engine's host levels, OUTSIDE the plugin's chunk) survives freeze → unfreeze. The freeze
// snapshot records it; a Dry/Wet changed while frozen (behind the app's back, like a knob) is set
// back on unfreeze; and the engine (S-123) reports `host.automated` on the raw state.
// `node scripts/live-electron/freeze-dry-wet.mjs` after a build (+ `npm run rebuild:electron`).
// The first plugin use scans plugins in the SCRATCH engine (Surge XT Effects must be installed).
import { execSync } from 'child_process';
import * as fs from 'fs';
import { HOME, S, api, engineCall, jobCompleted, log, realProfileFingerprint, sleep, teardown, waitJob } from './launch.mjs';
import { seeded } from './seed.mjs';

const FX_NAME = process.env.LIVE_TRACK_FX ?? 'Surge XT Effects';
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const close = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-6;

const realBefore = realProfileFingerprint();
let app;
try {
  const s = await seeded({ tracks: [['Lead', 'lead']], arrangement: false });
  app = s.app;
  const notes = [0, 4, 8, 12].map((b) => ({ pitch: 60 + b, startBeat: b, durationBeats: 3, velocity: 1 }));
  log('notes:', (await api('midi_write_notes', { track: 'Lead', notes, bars: 4 }))?.data?.message ?? '');

  // The FX: a scanned external plugin on the Lead track. The scan's descriptors come straight from
  // the SCRATCH engine (the first scan in a fresh profile takes a while).
  log(`scanning plugins in the scratch engine for "${FX_NAME}"…`);
  const scanned = unwrap(await engineCall(app, 'plugin.scan', {}, 900_000));
  const fx = (Array.isArray(scanned) ? scanned : scanned?.plugins ?? []).find((p) => String(p.name ?? '') === FX_NAME || String(p.name ?? '').includes(FX_NAME));
  if (!fx) throw new Error(`"${FX_NAME}" not in the scan: ${JSON.stringify(scanned).slice(0, 300)}`);
  const added = await api('fx_add_plugin', { track: 'Lead', pluginId: fx.pluginId }, 120_000);
  log('fx_add_plugin:', JSON.stringify(added).slice(0, 240));
  const trackId = String(added?.data?.changes?.trackId ?? '');
  const pluginIndex = Number(added?.data?.changes?.pluginIndex);
  if (!trackId || !Number.isInteger(pluginIndex)) throw new Error('no trackId / pluginIndex from fx_add_plugin');

  // Dry / Wet away from the legacy engine's defaults (dry 0 / wet 1).
  await engineCall(app, 'plugin.setRawState', { trackId, pluginIndex, host: { dry: 0.3, wet: 0.4 } });
  const before = unwrap(await engineCall(app, 'plugin.getRawState', { trackId, pluginIndex }));
  log('host before freeze:', JSON.stringify(before?.host));
  check('S-122 setup: Dry/Wet set on the FX (0.3 / 0.4)', close(before?.host?.dry, 0.3) && close(before?.host?.wet, 0.4), JSON.stringify(before?.host));
  check('S-123 the engine reports host.automated on the raw state', typeof before?.host?.automated === 'object' && before?.host?.automated !== null, JSON.stringify(before?.host?.automated));

  // Freeze (renders the stem; the snapshot records Dry/Wet).
  const frozen = await waitJob(await api('track_freeze', { track: 'Lead' }, 300_000), 300_000);
  check('S-122 setup: the freeze finished', jobCompleted(frozen), JSON.stringify(frozen).slice(0, 200));
  log('track_freeze:', JSON.stringify(frozen).slice(0, 240));
  const scratchDb = `${HOME}/Library/Application Support/signals-and-sorcery/sas-music-engine.db`;
  const snapshotJson = execSync(
    `sqlite3 "file:${scratchDb}?mode=ro" "SELECT snapshot_json FROM track_freezes WHERE is_active = 1 LIMIT 1"`,
    { encoding: 'utf8' }
  ).trim();
  const snapshot = snapshotJson ? JSON.parse(snapshotJson) : null;
  // The FX by its EXACT name: a prefix ("Surge") also matches the track's instrument (Surge XT).
  const isFx = (name) => String(name ?? '') === FX_NAME;
  const snapFx = snapshot?.chain?.find((c) => isFx(c.name));
  log('snapshot chain:', JSON.stringify((snapshot?.chain ?? []).map((c) => [c.name, c.host ?? null])));
  check('S-122 the freeze snapshot records the FX\'s Dry/Wet', close(snapFx?.host?.dry, 0.3) && close(snapFx?.host?.wet, 0.4), JSON.stringify(snapFx?.host ?? null));

  // A Dry/Wet change while frozen, behind the app's back (a knob in the plugin's own window).
  await engineCall(app, 'plugin.setRawState', { trackId, pluginIndex, host: { dry: 0.9, wet: 0.1 } });
  log('host while frozen (drifted):', JSON.stringify(unwrap(await engineCall(app, 'plugin.getRawState', { trackId, pluginIndex }))?.host));

  // Unfreeze: the snapshot's Dry/Wet comes back.
  const thawed = await waitJob(await api('track_unfreeze', { track: 'Lead' }, 300_000), 300_000);
  log('track_unfreeze:', JSON.stringify(thawed).slice(0, 240));
  await sleep(500);
  const chain = unwrap(await engineCall(app, 'plugin.list', { trackId })) ?? [];
  const now = (Array.isArray(chain) ? chain : chain.plugins ?? []).find((p) => isFx(p.name));
  log('chain after unfreeze:', JSON.stringify((Array.isArray(chain) ? chain : chain.plugins ?? []).map((p) => [p.index, p.name])));
  const after = now ? unwrap(await engineCall(app, 'plugin.getRawState', { trackId, pluginIndex: now.index })) : null;
  log('host after unfreeze:', JSON.stringify(after?.host));
  check('S-122 unfreeze restores the snapshot\'s Dry/Wet (0.3 / 0.4)', close(after?.host?.dry, 0.3) && close(after?.host?.wet, 0.4), JSON.stringify(after?.host));
  check('S-122 …and the unfreeze finished', jobCompleted(thawed), JSON.stringify(thawed).slice(0, 160));
} catch (err) {
  check('the run finished', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint();
  check('the real profile was not touched', JSON.stringify(realBefore) === JSON.stringify(realAfter));
  fs.writeFileSync(`${S}/freeze-dry-wet-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length > 0 ? 1 : 0);
}

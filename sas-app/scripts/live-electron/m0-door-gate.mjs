// Chat-to-DAW M0 apply gate (D-185), live in the isolated scratch app — never Steve's data, never :9998.
//   M0_GATE=boot     the door: api.json (0600, bound port) written, a verified CLI token, /whoami durable (the intent
//                    log on SQLite once 095 is registered), migrations 095–097 present, an intent from the CLI, the
//                    file removed when the API server stops.
//   M0_GATE=latency  p50/p95 of the top-10 mutations through the door (run twice: LIVE_APP_ENV='{"SAS_INTENT_INVERSE":"1"}').
//   M0_GATE=demo     demo 1: `ui_scene_select --performance narrated` moves the UI, frames of the glide, ui_screenshot.
// Results: <scratch>/m0-gate-<mode>-results.json; frames in <scratch>/shots/.
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { APP, DOOR_FILE, HOME, S, SHOTS, API_PORT, log, sleep, teardown, waitJob } from './launch.mjs';
import { seeded } from './seed.mjs';

const MODE = process.env.M0_GATE ?? 'boot';
const INVERSE = (() => {
  try {
    return JSON.parse(process.env.LIVE_APP_ENV ?? '{}').SAS_INTENT_INVERSE === '1';
  } catch {
    return false;
  }
})();
const results = { mode: MODE, inverse: INVERSE, checks: [], at: new Date().toISOString() };
const check = (name, pass, detail) => {
  results.checks.push({ name, pass: pass === true, detail });
  log(pass === true ? 'PASS' : 'FAIL', name, detail === undefined ? '' : JSON.stringify(detail).slice(0, 300));
};
const DOOR = DOOR_FILE;
const door = () => JSON.parse(fs.readFileSync(DOOR, 'utf8'));
async function call(pathname, { token, method = 'GET', body } = {}) {
  const res = await fetch(`http://127.0.0.1:${API_PORT}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(120_000),
  });
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: await res.json() };
}
const exec = (action, params, token) => call('/api/v1/execute', { token, method: 'POST', body: { action, params } });
const sql = async (q, token) => (await exec('db_query', { sql: q }, token)).body?.data?.changes?.rows ?? null;
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? null : s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

let app;
try {
  ({ app } = await seeded({ tracks: [['Kick', 'kicks'], ['Bass', 'bass']], arrangement: false }));
  const d = door();
  const token = d.token;

  if (MODE === 'boot') {
    const st = fs.statSync(DOOR);
    check('api.json exists, 0600, in a 0700 dir', (st.mode & 0o777) === 0o600 && (fs.statSync(path.dirname(DOOR)).mode & 0o777) === 0o700, {
      mode: (st.mode & 0o777).toString(8),
    });
    check('api.json names the bound port and this pid', d.port === API_PORT && d.pid > 0 && d.auth === 'compat', { port: d.port, auth: d.auth });
    const anon = await call('/api/v1/whoami');
    check('tokenless /whoami: unverified, legacy agent (compat)', anon.body?.data?.actor?.verified === false && anon.body?.data?.legacyProvenance === 'agent', anon.body?.data);
    const me = await call('/api/v1/whoami', { token });
    check('token /whoami: verified local:cli-door, legacy agent (gating unchanged)',
      me.body?.data?.actor?.verified === true && me.body?.data?.actor?.participantId === 'local:cli-door' && me.body?.data?.legacyProvenance === 'agent', me.body?.data);
    check('intent log is durable (SQLite, migration 095 registered)', me.body?.data?.intentLogDurable === true, { durable: me.body?.data?.intentLogDurable });
    const tables = await sql(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_intents','session_intent_checkpoints','goals','goal_events','goal_scope_claims','memories','measurements') ORDER BY name`, token);
    check('migrations 095–097 ran (7 tables)', Array.isArray(tables) && tables.length === 7, tables);
    const bad = await call('/api/v1/whoami', { token: 'sas_not_a_real_token' });
    check('unknown token → served unverified + warning header', bad.status === 200 && bad.headers['x-sas-auth-warning'] === 'unknown-token', { status: bad.status });
    // The in-tree CLI, as a user would run it: HOME = the scratch home, so it finds api.json itself.
    const cli = path.join(APP, 'dist', 'cli', 'sas.js');
    const kick = (await sql(`SELECT engine_track_id FROM tracks WHERE display_name = 'Kick' AND project_id = (SELECT id FROM projects LIMIT 1)`, token))?.[0]?.engine_track_id;
    let cliOut = '';
    try {
      cliOut = execFileSync(process.execPath, [cli, 'dsl_track_mute', '--trackId', String(kick), '--mute', 'true'], {
        env: { PATH: process.env.PATH, HOME, SAS_API_URL: `http://127.0.0.1:${API_PORT}` },
        encoding: 'utf8',
        timeout: 60_000,
      });
    } catch (e) {
      cliOut = String(e.stdout ?? e.message);
    }
    const intents = (await call('/api/v1/intents?project=all&limit=1000', { token })).body?.data?.intents ?? [];
    const cliIntent = [...intents].reverse().find((i) => i.tool === 'dsl_track_mute');
    check('a `sas` CLI mutation lands in the intent log with the VERIFIED door actor', cliIntent?.actor?.verified === true && cliIntent?.actor?.participantId === 'local:cli-door' && cliIntent?.status === 'applied', {
      intent: cliIntent ? { seq: cliIntent.seq, status: cliIntent.status, actor: cliIntent.actor, fieldKeys: cliIntent.fieldKeys } : null,
      cli: cliOut.slice(0, 200),
    });
    const userIntent = intents.find((i) => i.actor?.participantId === 'local:owner');
    check('user (IPC) mutations from the seed carry the local:owner actor', userIntent !== undefined, userIntent ? { tool: userIntent.tool, seq: userIntent.seq } : null);
    await app.evaluate(() => globalThis.__sasApiServer?.stop());
    await sleep(500);
    check('api.json removed when the API server stops', !fs.existsSync(DOOR));
  }

  if (MODE === 'latency') {
    const N = Number(process.env.M0_GATE_N) || 15;
    const projectId = (await sql(`SELECT id FROM projects LIMIT 1`, token))?.[0]?.id;
    const tracks = await sql(`SELECT engine_track_id AS id, display_name AS name FROM tracks WHERE project_id = '${projectId}' ORDER BY display_name`, token);
    const kick = tracks.find((t) => t.name === 'Kick')?.id;
    const bass = tracks.find((t) => t.name === 'Bass')?.id;
    const sceneDb = (await sql(`SELECT id FROM loop_sections WHERE project_id = '${projectId}' LIMIT 1`, token))?.[0]?.id;
    const ops = [
      ['dsl_track_mute', (i) => ({ trackId: kick, mute: i % 2 === 0 })],
      ['dsl_track_solo', (i) => ({ trackId: bass, solo: i % 2 === 0 })],
      ['dsl_track_volume', (i) => ({ trackId: kick, volume: i % 2 === 0 ? 0.5 : 0.7 })],
      ['dsl_track_pan', (i) => ({ trackId: kick, pan: i % 2 === 0 ? -0.2 : 0.2 })],
      ['dsl_track_rename', (i) => ({ trackId: bass, name: i % 2 === 0 ? 'Bass B' : 'Bass' })],
      ['dsl_track_set_role', (i) => ({ track: bass, role: i % 2 === 0 ? 'bass' : 'keys' })],
      ['scene_set_bars', (i) => ({ sceneId: sceneDb, barLength: i % 2 === 0 ? 8 : 4 })],
      ['scene_set_level', (i) => ({ scene: sceneDb, levelDb: i % 2 === 0 ? -3 : 0 })],
      ['dsl_set_tempo', (i) => ({ bpm: i % 2 === 0 ? 122 : 124 })],
      ['scene_set_time_signature', (i) => ({ sceneId: sceneDb, timeSignature: i % 2 === 0 ? '3/4' : '4/4' })],
    ];
    results.latency = {};
    for (const [tool, params] of ops) {
      const ms = [];
      let failures = 0;
      let firstError;
      for (let i = 0; i < N; i++) {
        const t0 = performance.now();
        const r = await exec(tool, params(i), token);
        ms.push(performance.now() - t0);
        if (!r.body?.success || r.body?.data?.success === false) {
          failures++;
          firstError ??= String(r.body?.data?.error ?? r.body?.data?.message ?? r.body?.error ?? '').slice(0, 200);
        }
      }
      results.latency[tool] = { n: N, p50: Number(pct(ms, 50).toFixed(1)), p95: Number(pct(ms, 95).toFixed(1)), failures, ...(firstError ? { firstError } : {}) };
      log(tool, JSON.stringify(results.latency[tool]));
    }
    const intents = (await call('/api/v1/intents?project=all&limit=1000', { token })).body?.data?.intents ?? [];
    const recorded = intents.filter((i) => ops.some(([t]) => t === i.tool));
    results.inverseCoverage = {
      intents: recorded.length,
      withInverse: recorded.filter((i) => i.inverse && !i.inverse.unavailable).length,
      withCheckpoint: recorded.filter((i) => i.checkpointId).length,
      unavailable: recorded.filter((i) => i.inverse?.unavailable).length,
    };
    check(`inverse capture ${INVERSE ? 'ON records inverses' : 'OFF records none'}`, INVERSE ? results.inverseCoverage.withInverse + results.inverseCoverage.withCheckpoint > 0 : results.inverseCoverage.withInverse === 0, results.inverseCoverage);
    check('every latency call succeeded', Object.values(results.latency).every((l) => l.failures === 0), results.latency);
  }

  if (MODE === 'demo') {
    const page = app.windows().find((w) => !w.isClosed());
    const projectId = (await sql(`SELECT id FROM projects LIMIT 1`, token))?.[0]?.id;
    log('creating a second scene');
    await waitJob(await (await fetch(`http://127.0.0.1:${API_PORT}/api/v1/execute`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'scene_create', params: { name: 'Second' } }),
    })).json());
    await sleep(2000);
    const rows = await sql(`SELECT id, name FROM loop_sections WHERE project_id = '${projectId}' ORDER BY created_at`, token);
    const before = (await exec('ui_view_state', {}, token)).body?.data;
    const target = rows.find((r) => r.id !== before?.changes?.composeSceneId) ?? rows[0];
    log('target scene', target.id, '(the one NOT in compose now; compose =', before?.changes?.composeSceneId, ')');
    fs.mkdirSync(SHOTS, { recursive: true });
    // In-page sampler (~30 ms): which scene card lies under the highlight's centre and under the cursor tip. The overlay
    // is pointer-events:none, so elementFromPoint hits the card beneath it.
    await page.evaluate(() => {
      const sceneAt = (x, y) => document.elementFromPoint(x, y)?.closest('[data-scene-id]')?.getAttribute('data-scene-id') ?? null;
      const w = window;
      w.__m0Samples = [];
      w.__m0Sampler = setInterval(() => {
        const hl = document.querySelector('[data-testid="agent-cursor-highlight"]')?.getBoundingClientRect();
        const cur = document.querySelector('[data-testid="agent-cursor"]')?.getBoundingClientRect();
        w.__m0Samples.push({
          t: performance.now(),
          hl: hl && hl.width > 0 ? sceneAt(hl.left + hl.width / 2, hl.top + hl.height / 2) : undefined,
          cur: cur && cur.width > 0 ? sceneAt(cur.left + 1, cur.top + 1) : undefined,
        });
      }, 30);
    });
    let endFrame = null;
    const endWatcher = (async () => {
      for (let k = 0; k < 100 && !endFrame; k++) {
        const last = await page.evaluate(() => window.__m0Samples.at(-1) ?? null).catch(() => null);
        if (last?.hl === target.id) {
          endFrame = path.join(SHOTS, 'demo1-glide-end.png');
          await page.screenshot({ path: endFrame }).catch(() => {
            endFrame = null;
          });
        }
        await sleep(20);
      }
    })();
    let shooting = true;
    const frames = [];
    const shooter = (async () => {
      let k = 0;
      while (shooting && k < 40) {
        const f = path.join(SHOTS, `demo1-glide-${String(k).padStart(2, '0')}.png`);
        try {
          await page.screenshot({ path: f });
          frames.push({ file: f, t: performance.now() });
        } catch {
          /* window busy */
        }
        k++;
        await sleep(80);
      }
    })();
    const t0 = performance.now();
    const r = await exec('ui_scene_select', { sceneId: target.id, performance: 'narrated' }, token);
    const durationMs = performance.now() - t0;
    shooting = false;
    await shooter;
    await endWatcher;
    const samples = await page.evaluate(() => {
      clearInterval(window.__m0Sampler);
      return window.__m0Samples;
    });
    const highlighted = samples.filter((x) => x.hl !== undefined && x.hl !== null).map((x) => x.hl);
    const cursorScenes = [...new Set(samples.map((x) => x.cur).filter((x) => typeof x === 'string'))];
    const after = (await exec('ui_view_state', {}, token)).body?.data;
    const shot = (await exec('ui_screenshot', {}, token)).body?.data;
    results.demo = {
      target,
      durationMs: Number(durationMs.toFixed(0)),
      result: { success: r.body?.data?.success, message: r.body?.data?.message, intentId: r.body?.intentId },
      framesDuringCommand: frames.filter((f) => f.t >= t0 && f.t <= t0 + durationMs).map((f) => f.file),
      uiScreenshot: shot?.changes ?? shot,
      viewStateBefore: before?.changes,
      viewStateAfter: after?.changes,
    };
    check('ui_scene_select (narrated) succeeded', r.body?.data?.success === true, results.demo.result);
    results.demo.aim = { samples: samples.length, highlightSamples: highlighted.length, highlightedScenes: [...new Set(highlighted)], cursorOverScenes: cursorScenes, endFrame };
    check('the highlight is ALWAYS on the target card (data-scene-id === target)', highlighted.length > 0 && highlighted.every((id) => id === target.id), results.demo.aim);
    check('a frame at the end of the glide (highlight on the target) was captured', endFrame !== null, { endFrame });
    check('the compose scene moved from the previously active scene to the target',
      before?.changes?.composeSceneId !== target.id && after?.changes?.composeSceneId === target.id,
      { before: before?.changes?.composeSceneId, after: after?.changes?.composeSceneId, target: target.id });
        check('frames captured during the narrated glide', results.demo.framesDuringCommand.length > 0, { frames: results.demo.framesDuringCommand.length, durationMs: results.demo.durationMs });
  }
} catch (err) {
  check('run completed', false, String(err?.stack ?? err).slice(0, 800));
} finally {
  fs.writeFileSync(path.join(S, `m0-gate-${MODE}${INVERSE ? '-inverse' : ''}-results.json`), JSON.stringify(results, null, 2));
  if (app) await teardown(app);
  const failed = results.checks.filter((c) => !c.pass).length;
  log(`done: ${results.checks.length - failed}/${results.checks.length} checks pass`);
  process.exit(failed === 0 ? 0 : 1);
}

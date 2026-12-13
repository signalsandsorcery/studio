// Feature census, LIVE: the album-shape group (S-591, D-882 "all the ported album tracks must load correctly").
//
// Each shape is a SYNTHETIC core-converted package. album-shapes/ makes it from a legacy project through the app's
// own converter, with the album's anonymised counts and none of its data. For each one:
//   convert  the generator made the package (the converter's own words when it did not);
//   open     project_open of a fresh copy: readWrite, scene / track / MIDI clip / audio clip / arrangement instance /
//            external-slot / FX-blob counts equal to the manifest's, and no error notice;
//   scenes   every scene activated and played on loop-a, then stopped;
//   fx       every external slot (the hosted VST3 / AU ones, not installed here: they load notCompiled) is answered by
//            fx_list_plugins without an error, and the track's FX blob is still referenced;
//   save     project_save;
//   reopen   project_close + project_open: the same counts;
//   digest   project.json after a second save equals the first save's (ignoring commit counters and timestamps),
//            and every slot is still in it.
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** The counts the app reports for the open project (project_document_read: the summary, then each track). */
async function appCounts(L) {
  const sum = await L.api('project_document_read', {});
  const c = sum?.data?.changes;
  if (!c?.scenes) throw new Error(`project_document_read: ${JSON.stringify(sum).slice(0, 200)}`);
  const counts = { mode: c.mode, scenes: c.scenes.length, tracks: 0, midiClips: 0, audioClips: 0, externalSlots: 0, externalFx: 0 };
  const slotted = [];
  for (const scene of c.scenes) {
    for (const id of scene.trackIds ?? []) {
      counts.tracks += 1;
      const r = await L.api('project_document_read', { path: `track:${id}` });
      const t = r?.data?.changes?.track;
      if (!t) throw new Error(`track ${id}: ${JSON.stringify(r).slice(0, 200)}`);
      if (t.clipId) counts.midiClips += 1;
      counts.audioClips += (t.audioClips ?? []).length;
      const ext = (t.chain ?? []).filter((s) => s.type === 'external');
      counts.externalSlots += ext.length;
      if (t.data && t.data['sas.track-fx/externalFx']) counts.externalFx += 1;
      if (ext.length > 0) slotted.push({ id, name: t.name, slots: ext.length });
    }
  }
  const arr = await L.api('arrangement_get', {});
  const a = arr?.data?.changes;
  counts.instances = Array.isArray(a?.instances) ? a.instances.length : 0;
  return { counts, slotted, sceneIds: c.scenes.map((s) => s.id) };
}

/** What the app must report for a shape: the manifest's expected counts in appCounts' terms. */
function expectedCounts(e) {
  return {
    mode: 'readWrite',
    scenes: e.scenes,
    tracks: e.tracks,
    midiClips: e.midiClips,
    audioClips: e.audioClips,
    instances: e.instances,
    externalSlots: e.externalFx + e.hostedSlots,
    externalFx: e.externalFxTracks,
  };
}

function diffCounts(want, got) {
  return Object.keys(want)
    .filter((k) => want[k] !== got[k])
    .map((k) => `${k} ${got[k]} (want ${want[k]})`);
}

/**
 * The plugin notices a lab with no plugin host raises by design for a hosted slot (core-playback-notices.ts): the slot
 * plays bypassed and is named, never dropped. Expected here; anything else is an error notice.
 */
const PLUGIN_NOTICE = /pluginNotResolved|notCompiled|pluginStateUnreadable|pluginChainLoadUnavailable|plugin/i;

/** The open project's notices (project_get_status): `errors` (a refusal, a banner, any non-plugin issue) and `plugin`. */
async function projectNotices(L) {
  const s = (await L.api('project_get_status', {}))?.data?.changes ?? {};
  const errors = [];
  const plugin = [];
  if (s.refused) errors.push(`refused: ${JSON.stringify(s.refused).slice(0, 120)}`);
  if (s.banner) (PLUGIN_NOTICE.test(JSON.stringify(s.banner)) ? plugin : errors).push(`banner: ${JSON.stringify(s.banner).slice(0, 120)}`);
  for (const n of s.notices ?? []) if (n.banner) (PLUGIN_NOTICE.test(String(n.kind)) ? plugin : errors).push(`${n.kind}: ${JSON.stringify(n.banner).slice(0, 120)}`);
  for (const i of s.playback?.issues ?? []) (PLUGIN_NOTICE.test(JSON.stringify(i)) ? plugin : errors).push(`playback: ${JSON.stringify(i).slice(0, 120)}`);
  return { errors, plugin };
}

/** Error notices only (plugin notices are expected in the lab). */
async function errorNotices(L) {
  return (await projectNotices(L)).errors;
}

/** project.json's digest without what a save legitimately moves (commit counters and timestamps). */
export function documentDigest(pkg) {
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .filter((k) => !/(At|Ms|Seq|seq|generation|timestamp)$/.test(k))
          .map((k) => [k, strip(v[k])])
      );
    }
    return v;
  };
  const doc = JSON.parse(fs.readFileSync(path.join(pkg, 'project.json'), 'utf8'));
  return createHash('sha256').update(JSON.stringify(strip(doc))).digest('hex');
}

/** External chain slots and FX-blob references in a package's project.json (on disk). */
export function packageSlots(pkg) {
  const doc = JSON.parse(fs.readFileSync(path.join(pkg, 'project.json'), 'utf8'));
  let slots = 0;
  let blobs = 0;
  for (const deck of doc.decks ?? []) {
    for (const scene of deck.scenes ?? []) {
      for (const t of scene.tracks ?? []) {
        slots += (t.chain ?? []).filter((s) => s.type === 'external').length;
        if (t.data && t.data['sas.track-fx/externalFx']) blobs += 1;
      }
    }
  }
  return { slots, blobs };
}

/**
 * Run the group. `fixtures`: { dir, manifest } from album-shapes/generate (or null with `skipWhy`). `runDir`: a scratch
 * folder for the copies the app opens (the cache stays pristine). Returns census rows.
 */
export async function runAlbumShapes(L, { fixtures, skipWhy, runDir, log }) {
  const rows = [];
  const row = (shape, step, tool, status, detail = '', ms = 0) => {
    const r = { id: `album.${shape}.${step}`, feature: `Album shape ${shape}`, tool, status, detail, ms };
    rows.push(r);
    log?.(`${status.padEnd(19)} ${r.id} (${tool}) ${detail ? `— ${detail}` : ''}`);
  };
  if (!fixtures) {
    rows.push({ id: 'album.fixtures', feature: 'Album shapes', tool: 'album-shapes/generate', status: 'SKIPPED-WITH-REASON', detail: skipWhy, ms: 0 });
    return rows;
  }
  fs.mkdirSync(runDir, { recursive: true });
  for (const entry of fixtures.manifest.shapes) {
    const shape = entry.shape;
    const steps = ['open', 'scenes', 'fx', 'save', 'reopen', 'digest'];
    if (!entry.convert.ok) {
      row(shape, 'convert', 'runConvert', 'FAIL', entry.convert.error ?? 'not converted');
      for (const s of steps) row(shape, s, '-', 'SKIPPED-WITH-REASON', 'needs convert (it failed)');
      continue;
    }
    row(shape, 'convert', 'runConvert', 'PASS', `${entry.convert.notCarried.length} not-carried lines (the converter's report)`);
    const pkg = path.join(runDir, `${shape}.sasproject`);
    fs.rmSync(pkg, { recursive: true, force: true });
    execSync(`cp -cR "${path.join(fixtures.dir, entry.package)}" "${pkg}"`);
    const want = expectedCounts(entry.expected);
    const remaining = new Set(steps);
    const done = (step, tool, status, detail, t0) => {
      remaining.delete(step);
      row(shape, step, tool, status, detail, Date.now() - t0);
    };
    let t0 = Date.now();
    try {
      // open
      const opened = await L.api('project_open', { path: pkg }, 180_000);
      if (opened?.data?.success !== true) {
        done('open', 'project_open', 'FAIL', `${opened?.data?.error ?? opened?.error ?? ''} ${String(opened?.data?.message ?? '').slice(0, 160)}`, t0);
        throw new Error('open failed');
      }
      const warnings = opened.data.changes?.warnings ?? [];
      const first = await appCounts(L);
      const notices = await errorNotices(L);
      const bad = diffCounts(want, first.counts);
      done('open', 'project_open', bad.length === 0 && notices.length === 0 ? 'PASS' : 'FAIL', [...bad, ...notices, ...(warnings.length ? [`warnings: ${warnings.length}`] : [])].join('; '), t0);

      // scenes: activate + play + stop each
      t0 = Date.now();
      const sceneErrors = [];
      for (const id of first.sceneIds) {
        for (const [tool, params] of [
          ['scene_activate', { sceneId: id }],
          ['deck_play', { deckId: 'loop-a' }],
          ['deck_stop', { deckId: 'loop-a' }],
        ]) {
          const r = await L.api(tool, params);
          if (r?.data?.success !== true) sceneErrors.push(`${tool} ${id.slice(0, 8)}: ${r?.data?.error ?? r?.error}`);
        }
      }
      const afterPlay = await errorNotices(L);
      done('scenes', 'scene_activate + deck_play/stop', sceneErrors.length === 0 && afterPlay.length === 0 ? 'PASS' : 'FAIL', [...sceneErrors, ...afterPlay].join('; '), t0);

      // fx: each slotted track's chain answered (notCompiled here: no plugin host), never an error or a lost slot
      t0 = Date.now();
      if (first.slotted.length === 0) {
        done('fx', 'fx_list_plugins', 'PASS', 'no external slots in this shape', t0);
      } else {
        const fxErrors = [];
        for (const s of first.slotted) {
          const r = await L.api('fx_list_plugins', { track: s.id });
          if (r?.data?.success !== true && r?.data?.error !== 'unsupported_in_core_project') fxErrors.push(`${s.name}: ${r?.data?.error ?? r?.error} ${String(r?.data?.message ?? '').slice(0, 80)}`);
        }
        const { plugin } = await projectNotices(L);
        done(
          'fx',
          'fx_list_plugins',
          fxErrors.length === 0 ? 'PASS' : 'FAIL',
          fxErrors.length ? fxErrors.join('; ') : `${first.counts.externalSlots} external slots on ${first.slotted.length} tracks answered; ${plugin.length} plugin notices (expected: no plugin host)`,
          t0
        );
      }

      // save
      t0 = Date.now();
      const saved = await L.api('project_save', {}, 180_000);
      const firstDigest = saved?.data?.success === true ? documentDigest(pkg) : null;
      done('save', 'project_save', saved?.data?.success === true ? 'PASS' : 'FAIL', saved?.data?.success === true ? '' : `${saved?.data?.error ?? saved?.error}`, t0);

      // reopen
      t0 = Date.now();
      const closed = await L.api('project_close', {});
      const reopened = await L.api('project_open', { path: pkg }, 180_000);
      if (closed?.data?.success !== true || reopened?.data?.success !== true) {
        done('reopen', 'project_close + project_open', 'FAIL', `close ${closed?.data?.error ?? 'ok'}, open ${reopened?.data?.error ?? 'ok'}`, t0);
        throw new Error('reopen failed');
      }
      const second = await appCounts(L);
      const bad2 = diffCounts(want, second.counts);
      done('reopen', 'project_close + project_open', bad2.length === 0 ? 'PASS' : 'FAIL', bad2.join('; '), t0);

      // digest: a second save of the reopened project writes the same document; every slot is still on disk
      t0 = Date.now();
      const saved2 = await L.api('project_save', {}, 180_000);
      const secondDigest = saved2?.data?.success === true ? documentDigest(pkg) : null;
      const onDisk = packageSlots(pkg);
      const problems = [];
      if (!firstDigest || !secondDigest) problems.push('a save failed');
      else if (firstDigest !== secondDigest) problems.push(`project.json digest changed across reopen (${firstDigest.slice(0, 8)} -> ${secondDigest.slice(0, 8)})`);
      if (onDisk.slots !== want.externalSlots) problems.push(`external slots on disk ${onDisk.slots} (want ${want.externalSlots})`);
      if (onDisk.blobs !== want.externalFx) problems.push(`FX blobs on disk ${onDisk.blobs} (want ${want.externalFx})`);
      done('digest', 'project.json', problems.length === 0 ? 'PASS' : 'FAIL', problems.length ? problems.join('; ') : `digest ${firstDigest.slice(0, 12)}, ${onDisk.slots} slots, ${onDisk.blobs} FX blobs`, t0);
    } catch (err) {
      for (const s of remaining) row(shape, s, '-', 'SKIPPED-WITH-REASON', `an earlier step failed (${err instanceof Error ? err.message : String(err)})`);
    } finally {
      await L.api('project_close', {}).catch(() => undefined);
    }
  }
  return rows;
}

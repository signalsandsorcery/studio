// Feature census, LIVE layer (S-591, D-879): launch the BUILT app in an isolated scratch profile (launch.mjs) and run a
// checklist of headless feature calls through its HTTP API (/api/v1/execute, the same registry every surface uses).
//
//   node scripts/feature-census/live.mjs [--out-dir <dir>] [--compare <live-baseline.json>] [--only <id,id>]
//
// Each check records PASS / FAIL / REFUSED-AS-DESIGNED (the app refused with a reason its preview list or core tool
// ledger names) / SKIPPED-WITH-REASON (needs an LLM, the cloud, the network or a binary this tree has not staged; such
// calls are never made). Output: <out-dir>/live-census.json and live-census.md. Exit 1 when --compare finds a loss.
//
// Isolation (all from launch.mjs, plus): ports default to 12480 (engine) / 12655 (API) / 12100 (MCP) here; the gateway
// points nowhere (http://127.0.0.1:9); SAS_REQUIRE_ISOLATED_HOME=1; the engine runs on its dummy device; only synthetic
// fixtures (a sine and a noise WAV written by this script) ever enter the project. After teardown (SIGKILL of our own
// process tree only) the run deletes the macOS preference plists and Chromium temp entries that appeared during it.
import { execSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..', '..');
const require = createRequire(import.meta.url);
const { compareLive } = require('./compare.js');
const { CHECKS, SKIPPED_LLM_CLOUD } = await import('./live-checks.mjs');
const { runAlbumShapes } = await import('./album-shape-checks.mjs');

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i >= 0) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

// The census's own port defaults (12xxx), set before launch.mjs reads them. launch.mjs refuses the real app's ports.
process.env.LIVE_ENGINE_PORT ??= '12480';
process.env.LIVE_API_PORT ??= '12655';
process.env.LIVE_MCP_PORT ??= '12100';
process.env.LIVE_ELECTRON_SCRATCH ??= path.join(os.tmpdir(), 'sas-feature-census');

const L = await import('../live-electron/launch.mjs');
const outDir = path.resolve(arg('--out-dir') ?? path.join(L.S, 'out'));
const only = arg('--only') ? new Set(arg('--only').split(',')) : null;

/** macOS preference plists and per-user temp entries that a run may leave (diffed before / after, ours only deleted). */
const PREFS = path.join(os.homedir(), 'Library', 'Preferences');
const USER_TMP = (() => {
  try {
    return execSync('getconf DARWIN_USER_TEMP_DIR', { encoding: 'utf8' }).trim();
  } catch {
    return os.tmpdir();
  }
})();
const leftoverPattern = { prefs: /^(com\.github\.Electron|com\.signalsandsorcery|Electron)\b.*\.plist$/, tmp: /^(\.com\.google\.Chrome\.|com\.google\.Chrome\.|scoped_dir|\.org\.chromium\.Chromium\.)/ };
const listDir = (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []);

function gitSha() {
  try {
    return execSync('git rev-parse HEAD', { cwd: APP_DIR, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** A 16-bit PCM mono WAV (synthetic fixture). */
function writeWav(file, seconds, rate, sample) {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(sample(i, rate) * 32767))), 44 + i * 2);
  fs.writeFileSync(file, buf);
}

function fixtures() {
  const dir = path.join(L.S, 'tmp', 'census-fixtures');
  fs.mkdirSync(dir, { recursive: true });
  const sine = path.join(dir, 'sine-440-2s.wav');
  const noise = path.join(dir, 'noise-2s.wav');
  // A 440 Hz sine with 4 clicks a second (onsets) at -6 dBFS; deterministic noise from a small LCG.
  writeWav(sine, 2, 48000, (i, r) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / r) * (i % (r / 4) < r / 40 ? 1 : 0.6));
  let seed = 12345;
  writeWav(noise, 2, 48000, () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed / 0x7fffffff - 0.5) * 0.4;
  });
  return { dir, sine, noise };
}

const UNSUPPORTED = 'unsupported_in_core_project';

/** One check's verdict from the tool's reply (the API envelope's `data` is the OperationResult). */
function judge(check, reply) {
  if (reply?.success === false) return { status: 'FAIL', detail: `API: ${reply.error}` };
  const r = reply?.data;
  if (!r || typeof r !== 'object') return { status: 'FAIL', detail: 'no result' };
  if (r.success === false) {
    const limitation = r.changes?.previewLimitation;
    if (typeof limitation === 'string') return { status: 'REFUSED-AS-DESIGNED', detail: `preview: ${limitation}` };
    if (r.error === UNSUPPORTED) return { status: 'REFUSED-AS-DESIGNED', detail: `core ledger: ${String(r.message).slice(0, 160)}` };
    if (check.refusalOk && check.refusalOk(r)) return { status: 'REFUSED-AS-DESIGNED', detail: String(r.message ?? r.error).slice(0, 160) };
    return { status: 'FAIL', detail: `${r.error ?? ''} ${String(r.message ?? '').slice(0, 200)}`.trim(), evidence: JSON.stringify(r.changes ?? r.remediation ?? null).slice(0, 600) };
  }
  const changes = r.changes ?? r.data?.changes ?? {};
  if (check.verify) {
    const why = check.verify(changes, r);
    if (why) return { status: 'FAIL', detail: `verify: ${why}` };
  }
  return { status: 'PASS', detail: check.note ?? '' };
}

async function runChecks(ctx) {
  const results = [];
  for (const check of CHECKS) {
    if (only && !only.has(check.id)) continue;
    const base = { id: check.id, feature: check.feature, tool: check.tool };
    if (check.skip) {
      const why = typeof check.skip === 'function' ? check.skip(ctx) : check.skip;
      if (why) {
        results.push({ ...base, status: 'SKIPPED-WITH-REASON', detail: why, ms: 0 });
        continue;
      }
    }
    const missing = (check.needs ?? []).filter((k) => ctx[k] === undefined || ctx[k] === null);
    if (missing.length > 0) {
      results.push({ ...base, status: 'SKIPPED-WITH-REASON', detail: `needs ${missing.join(', ')} (an earlier check failed)`, ms: 0 });
      continue;
    }
    const t0 = Date.now();
    let verdict;
    try {
      const params = typeof check.params === 'function' ? check.params(ctx) : check.params ?? {};
      let reply = await L.api(check.tool, params, check.timeoutMs ?? 120_000);
      // check.clarify === 'first': an ambiguous selector's clarification is answered with its first option (one retry).
      const option = reply?.data?.clarification?.options?.[0]?.mcp;
      if (check.clarify === 'first' && reply?.data?.success === false && option?.tool) {
        reply = await L.api(option.tool, option.tool === check.tool ? { ...params, ...option.args } : option.args ?? {}, check.timeoutMs ?? 120_000);
      }
      // Async tools answer a job id: wait for its end (jobs: wait_for_job; a failed job is the tool's failure).
      const jobId = reply?.data?.changes?.jobId;
      if (reply?.data?.success !== false && typeof jobId === 'string') {
        const done = await L.waitJob(reply, check.jobTimeoutMs ?? 180_000);
        const job = done?.data?.changes ?? {};
        if (job.status === 'completed' && job.result?.success === false) reply = { success: true, data: job.result };
        else if (job.status === 'completed') reply = { success: true, data: { success: true, changes: job.result?.changes ?? job.result ?? job } };
        else reply = { success: true, data: { success: false, error: job.error?.code ?? job.status ?? 'job_failed', message: typeof job.error === 'string' ? job.error : job.error?.message ?? JSON.stringify(job).slice(0, 300), changes: job.result?.changes ?? job.error?.changes } };
      }
      verdict = judge(check, reply);
      if (verdict.status === 'PASS' && check.after) check.after(reply.data.changes ?? {}, ctx, reply.data);
    } catch (err) {
      verdict = { status: 'FAIL', detail: `threw: ${err instanceof Error ? err.message : String(err)}` };
    }
    const row = { ...base, ...scrub(verdict), ms: Date.now() - t0 };
    results.push(row);
    L.log(`${row.status.padEnd(19)} ${row.id} (${row.tool}) ${row.detail ? `— ${row.detail}` : ''}`);
  }
  for (const s of SKIPPED_LLM_CLOUD) {
    if (only && !only.has(s.id)) continue;
    results.push({ id: s.id, feature: s.feature, tool: s.tool, status: 'SKIPPED-WITH-REASON', detail: s.reason, ms: 0 });
  }
  return results;
}

/** Machine paths out of the report (it is committed as a baseline): the scratch dir and the home become placeholders. */
function scrub(verdict) {
  const out = { ...verdict };
  for (const k of ['detail', 'evidence']) {
    if (typeof out[k] === 'string') out[k] = out[k].split(L.S).join('<scratch>').split(os.homedir()).join('<home>');
  }
  return out;
}

/** The core the run used: its file name and the build id written beside it (never a machine path). */
function coreIdentity() {
  const bin = process.env.LIVE_ENGINE_BINARY ?? null;
  if (!bin) return { binary: 'resources/sas-core (staged)', buildId: null };
  const idFile = `${bin}.build-id`;
  return { binary: path.basename(bin), buildId: fs.existsSync(idFile) ? fs.readFileSync(idFile, 'utf8').trim() : null };
}

function markdown(report) {
  const lines = [
    `# Feature census (live) — ${report.meta.appSha?.slice(0, 8) ?? 'unknown'}`,
    '',
    `Core: ${report.meta.core.binary}${report.meta.core.buildId ? ` (${report.meta.core.buildId})` : ''} · ${report.meta.startedAt} · ${Math.round(report.meta.durationMs / 1000)} s`,
    '',
    `| Status | Count |`,
    `|---|---|`,
    ...Object.entries(report.summary).map(([k, v]) => `| ${k} | ${v} |`),
    '',
    '| # | Feature | Check | Tool | Status | Detail |',
    '|---|---|---|---|---|---|',
    ...report.checks.map((c, i) => `| ${i + 1} | ${c.feature} | ${c.id} | \`${c.tool}\` | ${c.status} | ${String(c.detail ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`),
    '',
  ];
  return lines.join('\n');
}

async function main() {
  const started = Date.now();
  const prefsBefore = new Set(listDir(PREFS));
  const tmpBefore = new Set(listDir(USER_TMP));
  L.freshProfile();
  const fx = fixtures();
  const outScratch = path.join(L.S, 'tmp', 'census-out');
  fs.mkdirSync(outScratch, { recursive: true });
  const ctx = { fixtures: fx, out: outScratch, stagedBinaries: stagedBinaries() };
  let app = null;
  let checks = [];
  // Made before the app starts: generating with the app idle would leave the harness's keep-alive socket to a server
  // that has since closed it (the next fetch then fails).
  const albumFx = albumWanted() ? albumFixtures() : null;
  let killed = [];
  try {
    app = await L.launch({
      extraEnv: {
        SAS_REQUIRE_ISOLATED_HOME: '1',
        // Consent prompts (fs/audio analysis/stems) need a click: the census approves its own scratch fixtures.
        ERRANTRY_AUTO_CONSENT: '1',
      },
    });
    ctx.electronPid = app.process().pid;
    await waitApi();
    await L.waitEngineReady(Number(process.env.LIVE_ENGINE_WAIT_MS) || 180_000);
    try {
      ctx.coreBinaries = L.engineBinaries(app);
    } catch (err) {
      ctx.coreBinaries = [`error: ${err instanceof Error ? err.message : String(err)}`];
    }
    checks = await runChecks(ctx);
    if (albumFx) {
      checks.push(
        ...(await runAlbumShapes(L, {
          fixtures: albumFx.ok ? albumFx.value : null,
          skipWhy: albumFx.ok ? '' : albumFx.why,
          runDir: path.join(L.S, 'tmp', 'album-shapes'),
          log: L.log,
        })).map(scrub)
      );
    }
  } finally {
    if (app) {
      const pid = app.process().pid;
      killed = [pid];
      await L.teardown(app);
    }
    // Leftovers this run created (never a file that was there before it).
    for (const f of listDir(PREFS)) if (!prefsBefore.has(f) && leftoverPattern.prefs.test(f)) fs.rmSync(path.join(PREFS, f), { force: true });
    for (const f of listDir(USER_TMP)) if (!tmpBefore.has(f) && leftoverPattern.tmp.test(f)) fs.rmSync(path.join(USER_TMP, f), { recursive: true, force: true });
  }
  const summary = { PASS: 0, FAIL: 0, 'REFUSED-AS-DESIGNED': 0, 'SKIPPED-WITH-REASON': 0 };
  for (const c of checks) summary[c.status] = (summary[c.status] ?? 0) + 1;
  const report = {
    schema: 1,
    meta: {
      appSha: gitSha(),
      core: coreIdentity(),
      coreProcesses: (ctx.coreBinaries ?? []).length,
      ports: { engine: L.ENGINE_PORT, api: L.API_PORT, mcp: L.MCP_PORT },
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      killedRoot: killed,
    },
    summary,
    checks,
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'live-census.json'), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'live-census.md'), markdown(report));
  L.log(`live census: ${JSON.stringify(summary)} → ${outDir}`);
  const baselineFile = arg('--compare');
  if (!baselineFile) return 0;
  const result = compareLive(JSON.parse(fs.readFileSync(baselineFile, 'utf8')), report);
  for (const l of result.losses) console.log(`LOST    ${l}`);
  for (const a of result.added) console.log(`ADDED   ${a}`);
  for (const c of result.changed) console.log(`CHANGED ${c}`);
  console.log(`[census] live compare: ${result.losses.length} lost, ${result.added.length} added, ${result.changed.length} changed`);
  return result.losses.length === 0 ? 0 : 1;
}

/** The album-shape group runs unless --album-shapes=none (or --only names no album check). */
function albumWanted() {
  if (arg('--album-shapes') === 'none') return false;
  return !only || [...only].some((id) => id.startsWith('album'));
}

/**
 * The album-shape packages (album-shapes/generate.js), cached under <scratch>/album-shape-cache (freshProfile leaves it):
 * made by the app's converter with the `sas-convert` named by --sas-convert or LIVE_SAS_CONVERT. Without one the group
 * is one SKIPPED row. The generator runs in its own process with an isolated HOME (the converter's lab guard).
 */
function albumFixtures() {
  const bin = arg('--sas-convert') ?? process.env.LIVE_SAS_CONVERT;
  if (!bin) return { ok: false, why: 'no sas-convert given (--sas-convert <bin> or LIVE_SAS_CONVERT): the album-shape packages are made by the app\'s converter' };
  const cache = path.join(L.S, 'album-shape-cache');
  const genHome = path.join(cache, 'gen-home');
  fs.mkdirSync(path.join(genHome, 'tmp'), { recursive: true });
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(HERE, 'album-shapes', 'generate.js'), '--cache', cache, '--sas-convert', path.resolve(bin), '--album-shapes', arg('--album-shapes') ?? 'default'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: genHome, CFFIXED_USER_HOME: genHome, TMPDIR: `${path.join(genHome, 'tmp')}/`, SAS_REQUIRE_ISOLATED_HOME: '1', SAS_GATEWAY_URL: 'http://127.0.0.1:9', LANG: 'en_US.UTF-8' },
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stderr.write(r.stderr ?? '');
  const line = (r.stdout ?? '').trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? '';
  try {
    const head = JSON.parse(line);
    const value = { dir: head.dir, reused: head.reused, manifest: JSON.parse(fs.readFileSync(head.manifest, 'utf8')) };
    L.log(`album shapes: ${value.reused ? 'reused' : 'made'} ${value.manifest.shapes.length} packages in ${Date.now() - t0} ms`);
    return { ok: true, value };
  } catch {
    return { ok: false, why: `the generator failed (exit ${r.status}): ${(r.stderr ?? '').trim().split('\n').pop() ?? ''}`.slice(0, 300) };
  }
}

/** Which optional native binaries this tree has staged (checks that need a missing one are skipped, saying so). */
function stagedBinaries() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const has = (...p) => fs.existsSync(path.join(APP_DIR, 'resources', ...p));
  return {
    audioTool: has('audio-tool', arch) || has('audio-tool', process.arch),
    stemSplitter: has('stem-splitter', arch) || has('stem-splitter', process.arch),
    pluginHost: has('sas-core', arch, 'sas-host-child'),
  };
}

async function waitApi(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${L.API_PORT}/api/v1/health`, { signal: AbortSignal.timeout(3_000) });
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await L.sleep(1_000);
  }
  throw new Error(`the scratch app's API never answered on ${L.API_PORT}`);
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(2);
  }
);

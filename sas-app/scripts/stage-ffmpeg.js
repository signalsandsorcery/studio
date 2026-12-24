#!/usr/bin/env node
/**
 * D-868: stage the pinned ffmpeg binary that process_audio's `compress` op runs (ffmpeg `acompressor`), the way the
 * other native helpers are staged: resources/ffmpeg/<arch>/ffmpeg[.exe], gitignored, never built here.
 *
 *   1. get the platform's archive (scripts/ffmpeg-pins.json), trying the sources in order:
 *        a. an optional package producer mirror, which needs
 *           GitHub auth: a token from GH_TOKEN / GITHUB_TOKEN (GitHub API, never written anywhere), else the gh
 *           CLI's own login (`gh release download`), else the mirror is skipped;
 *        b. the upstream url.
 *      A source that fails, or whose bytes are not the pinned archive, is logged and the next one is tried.
 *      --archive <file> uses a local copy instead of both.
 *   2. refuse unless its SHA-256 is the pinned archiveSha256 (whichever source it came from)
 *   3. extract the one pinned member (`tar -xOf`: bsdtar reads zip and tar.xz on macOS and Windows; GNU tar on Linux
 *      reads the Linux tar.xz)
 *   4. refuse unless the binary's SHA-256 is the pinned binarySha256
 *   5. write it under a temp name, then rename into place (a fresh inode), mode 755
 *
 * Usage: node scripts/stage-ffmpeg.js [--platform darwin-arm64|linux-x64|win32-x64] [--archive <file>]
 *                                     [--out <dir>] [--dry-run]
 *   --platform  default: this machine. Another platform's binary can be staged too (e.g. into a payload folder).
 *   --out       write <dir>/<binary> instead of resources/ffmpeg/<arch>/<binary> (the Linux / Windows payload inputs).
 */

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROJECT_DIR = path.resolve(__dirname, '..');
const PINS_FILE = path.join(__dirname, 'ffmpeg-pins.json');
const SHA = /^[a-f0-9]{64}$/;
/** The global fetch, looked up when called (some test environments have none). */
const defaultFetch = (...a) => globalThis.fetch(...a);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadPins(file = PINS_FILE) {
  const pins = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (pins.schema !== 'sas-ffmpeg-pins/1' || !pins.platforms) throw new Error(`ffmpeg: unknown pins schema in ${file}`);
  return pins;
}

/** The pins key for a machine: darwin-arm64, linux-x64 or win32-x64. */
function platformKey(platform, arch) {
  return `${platform}-${arch}`;
}

/** Pure: what would be fetched, checked and written. */
function planStage(pins, key, { projectDir = PROJECT_DIR, out } = {}) {
  const pin = pins.platforms[key];
  if (!pin) throw new Error(`ffmpeg: no pinned build for ${key} (pinned: ${Object.keys(pins.platforms).join(', ')})`);
  for (const k of ['archiveSha256', 'binarySha256']) {
    if (!SHA.test(pin[k] || '')) throw new Error(`ffmpeg: ${key} has no valid ${k} pin`);
  }
  if (!/^https:\/\//.test(pin.url || '')) throw new Error(`ffmpeg: ${key} url must be https`);
  if (!/^[\w.-]+$/.test(pin.binary || '') || !/^[\w.-]+$/.test(pin.archDir || '')) throw new Error(`ffmpeg: ${key} has an invalid binary or archDir`);
  if (typeof pin.member !== 'string' || pin.member.split('/').some(p => !p || p === '..' || p === '.')) throw new Error(`ffmpeg: ${key} has an invalid member`);
  const dest = out ? path.join(path.resolve(out), pin.binary) : path.join(projectDir, 'resources', 'ffmpeg', pin.archDir, pin.binary);
  return { key, pin, dest };
}

/** Refuse bytes whose SHA-256 is not the pin. */
function assertSha(buf, want, what) {
  const got = sha256(buf);
  if (got !== want) throw new Error(`ffmpeg: ${what} SHA-256 mismatch (got ${got}, pinned ${want}); refusing to stage`);
}

async function fetchArchive(url, fetchImpl = defaultFetch, headers = {}) {
  const res = await fetchImpl(url, { redirect: 'follow', headers });
  if (!res.ok) throw new Error(`download failed (${res.status} ${res.statusText}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/** A GitHub token from the environment, or null. Only ever sent as a request header to api.github.com. */
function envToken(env) {
  const t = env.GH_TOKEN || env.GITHUB_TOKEN;
  return typeof t === 'string' && t.trim() ? t.trim() : null;
}

/**
 * The mirror asset through the GitHub API with a token: release by tag, then the asset by id as octet-stream (GitHub
 * redirects to storage; fetch drops the Authorization header on that cross-origin hop).
 */
async function mirrorViaApi(mirror, asset, token, fetchImpl = defaultFetch) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const rel = await fetchImpl(`https://api.github.com/repos/${mirror.repo}/releases/tags/${encodeURIComponent(mirror.tag)}`, { headers });
  if (!rel.ok) throw new Error(`mirror release lookup failed (${rel.status})`);
  const found = ((await rel.json()).assets || []).find(a => a && a.name === asset);
  if (!found) throw new Error(`mirror has no asset ${asset}`);
  return fetchArchive(`https://api.github.com/repos/${mirror.repo}/releases/assets/${found.id}`, fetchImpl, { ...headers, Accept: 'application/octet-stream' });
}

/** The mirror asset through the gh CLI's own login (no token handled here). */
function mirrorViaGh(mirror, asset, run = execFileSync) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-ffmpeg-gh-'));
  try {
    run('gh', ['release', 'download', mirror.tag, '-R', mirror.repo, '-p', asset, '-D', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    return fs.readFileSync(path.join(dir, asset));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The sources to try, in order: the mirror (when pinned and some auth exists), then upstream. */
function archiveSources(pins, plan, { env = process.env, fetchImpl = defaultFetch, run = execFileSync, hasGh = () => ghAvailable(run) } = {}) {
  const sources = [];
  const mirror = pins.mirror;
  if (mirror && plan.pin.mirrorAsset) {
    const token = envToken(env);
    if (token) sources.push({ name: `mirror ${mirror.repo}@${mirror.tag} (API, token from env)`, get: () => mirrorViaApi(mirror, plan.pin.mirrorAsset, token, fetchImpl) });
    else if (hasGh()) sources.push({ name: `mirror ${mirror.repo}@${mirror.tag} (gh CLI)`, get: async () => mirrorViaGh(mirror, plan.pin.mirrorAsset, run) });
  }
  sources.push({ name: `upstream ${plan.pin.url}`, get: () => fetchArchive(plan.pin.url, fetchImpl) });
  return sources;
}

function ghAvailable(run = execFileSync) {
  try {
    run('gh', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * The first source whose bytes are the pinned archive. A failing or mismatching source is logged and skipped; when
 * none delivers, every reason is in the error.
 */
async function acquireArchive(plan, sources, log = (m) => console.log(m)) {
  const failures = [];
  for (const src of sources) {
    try {
      const buf = await src.get();
      assertSha(buf, plan.pin.archiveSha256, `archive from ${src.name}`);
      return { archive: buf, source: src.name };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      failures.push(`${src.name}: ${why}`);
      log(`ffmpeg: ${src.name} unavailable (${why}); trying the next source`);
    }
  }
  throw new Error(`ffmpeg: no source delivered the pinned archive:\n  ${failures.join('\n  ')}`);
}

// Windows' own tar reads .zip and .tar.xz. The one that Git Bash finds first reads no .zip and takes C: for another computer.
const TAR = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

/**
 * One member's bytes from a zip / tar(.xz) archive file. bsdtar (macOS, Windows) reads both; GNU tar (Linux) reads
 * no zip, so a .zip goes through `unzip -p` first and falls back to tar when unzip is absent.
 */
function extractMember(archiveFile, member, run = execFileSync) {
  const opts = { maxBuffer: 1024 * 1024 * 1024 };
  if (/\.zip$/i.test(archiveFile)) {
    try {
      return run('unzip', ['-p', archiveFile, member], opts);
    } catch {
      // no unzip (Windows) or it failed: bsdtar below
    }
  }
  return run(TAR, ['-xOf', archiveFile, member], opts);
}

/**
 * Verify and stage. `archive` is the archive's bytes (fetched or read from --archive).
 * Returns the staged path.
 */
function stageFromArchive(plan, archive, run = execFileSync) {
  assertSha(archive, plan.pin.archiveSha256, 'archive');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-ffmpeg-'));
  try {
    const archiveFile = path.join(tmpDir, path.basename(new URL(plan.pin.url).pathname) || 'archive');
    fs.writeFileSync(archiveFile, archive);
    const bin = Buffer.from(extractMember(archiveFile, plan.pin.member, run));
    assertSha(bin, plan.pin.binarySha256, 'binary');
    fs.mkdirSync(path.dirname(plan.dest), { recursive: true });
    const temporary = `${plan.dest}.staging-${process.pid}`;
    try {
      fs.writeFileSync(temporary, bin, { mode: 0o755 });
      fs.chmodSync(temporary, 0o755);
      assertSha(fs.readFileSync(temporary), plan.pin.binarySha256, 'written binary');
      fs.renameSync(temporary, plan.dest);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return plan.dest;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseArgs(args) {
  const o = { dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--platform' || a === '--archive' || a === '--out') {
      const v = args[++i];
      if (!v) throw new Error(`stage-ffmpeg: ${a} needs a value`);
      o[a.slice(2)] = v;
    } else throw new Error(`stage-ffmpeg: unknown option ${a}`);
  }
  return o;
}

async function main(args, { pins = loadPins(), projectDir = PROJECT_DIR, host = { platform: process.platform, arch: process.arch }, sourceOpts = {} } = {}) {
  const o = parseArgs(args);
  const plan = planStage(pins, o.platform || platformKey(host.platform, host.arch), { projectDir, out: o.out });
  const rel = path.relative(projectDir, plan.dest);
  if (o.dryRun) {
    const from = o.archive || archiveSources(pins, plan, sourceOpts).map(x => x.name).join(', then ');
    console.log(`  would stage: ffmpeg ${pins.version} (${plan.key}, ${plan.pin.license}) from ${from} -> ${rel}`);
    return plan.dest;
  }
  const got = o.archive
    ? { archive: fs.readFileSync(o.archive), source: o.archive }
    : await acquireArchive(plan, archiveSources(pins, plan, sourceOpts));
  const dest = stageFromArchive(plan, got.archive);
  console.log(`ffmpeg ${pins.version} (${plan.key}) from ${got.source} verified and staged to ${rel}`);
  return dest;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`\nstage-ffmpeg FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

module.exports = { TAR, loadPins, platformKey, planStage, assertSha, extractMember, stageFromArchive, parseArgs, main, sha256, envToken, archiveSources, acquireArchive, mirrorViaApi };

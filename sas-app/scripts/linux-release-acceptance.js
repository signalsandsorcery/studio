/**
 * #289 / #249: the acceptance record of one Linux release's artifacts, the evidence publishLinux requires.
 *
 *   node scripts/linux-release-acceptance.js --deb <the .deb> --appimage <the .AppImage> --smokes <text> [--date <ISO>]
 *
 * Run after the artifacts passed their smokes. It derives everything from what is checked in and what was built: the
 * target from scripts/linux-payload.json (the core and plugin-host executables and their inventories), the loading
 * review of that host, and the acceptance of these exact artifacts (canonical names, bytes, SHA-256, the staged
 * inventory). It then runs the publisher's own verification against the record (no upload, no manifest) and writes
 * build/release-evidence/linux-release.json only if that passes. The record is reviewed and merged like code.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pub = require('./release-linux-publication');
const stage = require('./stage-linux-payload');

const APP_ROOT = path.resolve(__dirname, '..');
const OUT = path.join(APP_ROOT, 'build', 'release-evidence', 'linux-release.json');

/** The cargo features as identifiers (`crate:feature`). */
function featureList(cargoFeatures) {
  return Object.entries(cargoFeatures).flatMap(([crate, list]) => list.map(f => `${crate}:${f}`)).sort();
}

function targetOf(payload, inventories) {
  const { selection } = payload;
  const core = selection.core;
  const host = selection.hostChild;
  if (inventories.core.buildId !== core.buildId || inventories.host.elf?.sourceId !== host.elf.sourceId) {
    throw new Error('The inventories differ from the payload selection');
  }
  return {
    target: 'linux-x64',
    studioCommit: selection.studioCommit,
    wireLayoutRevision: selection.layout.wireRevision,
    core: {
      commit: core.commit, lockSha256: core.lockSha256, installedPath: `${pub.resourcesPath}/${pub.nativePaths.core}`,
      machine: core.elf.machine, sha256: core.elf.sha256, profile: core.profile, buildId: core.buildId,
    },
    host: {
      commit: host.commit, lockSha256: host.lockSha256, installedPath: `${pub.resourcesPath}/${pub.nativePaths.host}`,
      machine: host.elf.machine, sha256: host.elf.sha256, sourceId: host.elf.sourceId, features: featureList(host.cargoFeatures),
    },
  };
}

async function acceptance({ deb, appimage, smokes, date = new Date().toISOString(), inventories, exec = execFileSync }) {
  if (typeof smokes !== 'string' || smokes.trim() === '') throw new Error('Name the smokes these artifacts passed (--smokes)');
  const metadata = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
  const payload = stage.loadPayload();
  const target = targetOf(payload, inventories);
  const temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'linux-acceptance-'));
  try {
    const snapshots = { deb: path.join(temporary, 'a.deb'), appimage: path.join(temporary, 'a.AppImage') };
    const artifacts = {};
    for (const [format, file] of Object.entries({ deb, appimage })) {
      await pub.snapshotArtifact(file, snapshots[format]);
      artifacts[format] = { ...(await pub.identityOf(snapshots[format], metadata, format)) };
    }
    const record = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'resources', ...stage.RECORD.split('/')), 'utf8'));
    const evidence = {
      schema: 'sas-linux-release-evidence/1',
      target,
      loading: { status: 'accepted', policy: 'release', host: target.host },
      acceptance: { status: 'accepted', target, artifacts, inventory: record.files, date, smokes: smokes.trim() },
    };
    // The publisher's own checks, against the record: what would not publish is not written.
    const reviews = pub.assertReviews(evidence, artifacts, payload.selection.studioCommit);
    pub.assertDebArtifact(snapshots.deb, metadata, reviews, temporary, exec);
    pub.assertAppImageArtifact(snapshots.appimage, metadata, reviews, temporary, exec);
    return evidence;
  } finally {
    await fs.promises.rm(temporary, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const inputs = path.resolve(opt('--inputs') || path.join(APP_ROOT, '..', '..', 'sp-deb-inputs'));
  acceptance({
    deb: opt('--deb'), appimage: opt('--appimage'), smokes: opt('--smokes'), date: opt('--date'),
    inventories: {
      core: JSON.parse(fs.readFileSync(path.join(inputs, 'core-inventory.json'), 'utf8')),
      host: JSON.parse(fs.readFileSync(path.join(inputs, 'host-inventory.json'), 'utf8')),
    },
  }).then(evidence => {
    fs.writeFileSync(OUT, JSON.stringify(evidence, null, 2) + '\n');
    console.log(`Linux release evidence written: ${path.relative(APP_ROOT, OUT)}`);
  }).catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { acceptance, targetOf, featureList, OUT };

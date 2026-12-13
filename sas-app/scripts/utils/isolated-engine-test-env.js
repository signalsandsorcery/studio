/**
 * S-305 — the scratch home an engine test tier runs in (`npm run test:core`, and the release's core tier).
 *
 * On macOS the frameworks an engine and its plugin children use resolve "~" through CFFIXED_USER_HOME, not
 * HOME, so a test engine started under the real home writes into the real profile: on 2026-10-01, and again
 * in the v5.0.0 release run (2026-10-09, 08:59), a test engine rewrote the real audio device settings.
 * Every run gets a FRESH home in the OS temp dir (outside the user's home — the engine refuses any home
 * under the real one), with SAS_REQUIRE_ISOLATED_HOME=1 so the engine and its plugin children refuse
 * to start otherwise. Only this run's processes see it: npm, notarytool and gcloud keep the real home.
 * The spawning side (EngineTestClient, the tiers' own checks) checks the same rule:
 * src/test/helpers/isolated-engine-home.ts.
 *
 * Windows has no CFFIXED_USER_HOME and the engine guard cannot tell the real home there, so on win32
 * the environment is passed through unchanged.
 *
 * S-306b (D-122, "Copy list at test time"): WITHOUT `labRoot` (the retired engine tier's shape; no runner
 * uses it any more, its tests keep it honest), the scratch home is seeded with the `knownPluginList64` value
 * ONLY of the real `SAS Audio Engine/Settings.xml` (the plugin list and its scan blacklist), read through a
 * READ-ONLY open; the real file is never opened for write, and nothing else (no device setup) is copied.
 * No real file, or no readable list: a cold scan, said in one log line. A lab root is never seeded.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

/** The retired engine tier's settings file under a home (the per-user application-data folder + `SAS Audio Engine`). */
function engineSettingsPath(home, platform) {
  return platform === 'darwin'
    ? path.join(home, 'Library', 'SAS Audio Engine', 'Settings.xml')
    : path.join(home, '.config', 'SAS Audio Engine', 'Settings.xml');
}

/** The `knownPluginList64` <VALUE> element of that properties file (nested KNOWNPLUGINS XML), or null. */
function extractKnownPluginList(xml) {
  const match = /<VALUE name="knownPluginList64">[\s\S]*?<\/VALUE>/.exec(xml);
  if (!match || !/<KNOWNPLUGINS[\s>]/.test(match[0])) return null;
  return match[0];
}

/**
 * Seed `scratchHome`'s engine settings with the plugin list of `realHome`'s (read-only).
 * @returns {{ status: 'seeded', from: string, plugins: number, blacklisted: number } | { status: 'missing' | 'unreadable' | 'unparsable', from: string }}
 */
function seedPluginList(realHome, scratchHome, platform) {
  const from = engineSettingsPath(realHome, platform);
  if (!fs.existsSync(from)) return { status: 'missing', from };
  let xml;
  try {
    xml = fs.readFileSync(from, { encoding: 'utf8', flag: 'r' }); // read-only open, never a write
  } catch {
    return { status: 'unreadable', from };
  }
  const element = extractKnownPluginList(xml);
  if (!element) return { status: 'unparsable', from };
  const to = engineSettingsPath(scratchHome, platform);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, `<?xml version="1.0" encoding="UTF-8"?>\n\n<PROPERTIES>\n  ${element}\n</PROPERTIES>\n`);
  return {
    status: 'seeded',
    from,
    plugins: (element.match(/<PLUGIN\s/g) || []).length,
    blacklisted: (element.match(/<BLACKLISTED\s/g) || []).length,
  };
}

/** One log line for the seed result. */
function describeSeed(seed) {
  return seed.status === 'seeded'
    ? `plugin list seeded from ${seed.from} (${seed.plugins} plugins, ${seed.blacklisted} blacklisted; read-only copy)`
    : `no plugin list to seed (${seed.status}: ${seed.from}) — the tier scans every plugin COLD`;
}

/**
 * S-509 (L5 S8): with `labRoot: true` the run is a LAB ROOT for a lab `sas-core` (which refuses to start unless HOME
 * and CFFIXED_USER_HOME sit strictly inside its `--lab-root`): a fresh `sas-core-lab-*` folder in
 * `<real home>/sas-lab/home` (the core's lab allow-list), the
 * home is `<labRoot>/home` inside it, and `labRoot` names the folder to pass as `--lab-root`. Without it the
 * result is the retired engine tier's shape (a `sas-engine-test-home-*` folder, the plugin-list seed). No plugin
 * list is seeded for a lab root.
 *
 * @param {Record<string, string | undefined>} baseEnv
 * @param {{ platform?: NodeJS.Platform, tmpRoot?: string, realHome?: string, seedPluginList?: boolean, labRoot?: boolean }} [options]
 * @returns {{ env: Record<string, string | undefined>, home: string | null, labRoot: string | null, cleanup: () => void, seed: object | null }}
 */
function makeIsolatedEngineTestEnv(baseEnv, options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'win32') {
    return { env: { ...baseEnv }, home: null, labRoot: null, cleanup: () => undefined, seed: null };
  }
  const tmpRoot = fs.realpathSync(options.tmpRoot || os.tmpdir());
  // A lab sas-core's guard allows writes only inside `<real home>/sas-lab` (its lab allow-list, the same on every OS):
  // the lab root lives in `<real home>/sas-lab/home`, as the Windows lane's does (shape A of coreLabRootViolation).
  // A root in the OS temp dir would have every package write refused (PATH_REFUSED).
  let labRoot = null;
  if (options.labRoot) {
    const labParent = path.join(fs.realpathSync(options.realHome || os.userInfo().homedir), 'sas-lab', 'home');
    fs.mkdirSync(labParent, { recursive: true });
    labRoot = fs.mkdtempSync(path.join(fs.realpathSync(labParent), 'sas-core-lab-'));
  }
  let home;
  if (labRoot) {
    home = path.join(labRoot, 'home');
    fs.mkdirSync(home);
  } else {
    home = fs.mkdtempSync(path.join(tmpRoot, 'sas-engine-test-home-'));
  }
  const env = {
    ...baseEnv,
    HOME: home,
    ...(platform === 'darwin' ? { CFFIXED_USER_HOME: home } : {}),
    SAS_REQUIRE_ISOLATED_HOME: '1',
    // S-871: SAS_CORE_TEST_RUNNER_LAB_ROOT names the root THIS run made (the lab-core suites accept it: shape B of
    // coreLabRootViolation, src/test/helpers/isolated-engine-home.ts).
    ...(labRoot ? { SAS_CORE_TEST_LAB_ROOT: labRoot, SAS_CORE_TEST_RUNNER_LAB_ROOT: labRoot } : {}),
  };
  const seed =
    options.seedPluginList === false || labRoot
      ? null
      : seedPluginList(options.realHome || os.userInfo().homedir, home, platform);
  const owned = labRoot || home;
  const cleanup = () => fs.rmSync(owned, { recursive: true, force: true });
  return { env, home, labRoot, cleanup, seed };
}

// The Windows core runner uses the dedicated host lab lane. The legacy tier keeps its existing behavior.
function makeWindowsCoreLabEnv(baseEnv) {
  const realHome = fs.realpathSync.native(os.userInfo().homedir);
  const intended = path.join(realHome, 'sas-lab', 'home');
  const parent = fs.realpathSync.native(intended);
  if (parent.toLowerCase() !== intended.toLowerCase()) {
    throw new Error('the Windows lab parent is redirected');
  }
  const labRoot = fs.mkdtempSync(path.join(parent, 'sas-core-lab-'));
  const home = path.join(labRoot, 'home');
  const temp = path.join(home, 'tmp');
  const roaming = path.join(home, 'AppData', 'Roaming');
  const local = path.join(home, 'AppData', 'Local');
  for (const dir of [temp, roaming, local]) fs.mkdirSync(dir, { recursive: true });
  const drive = path.parse(home).root.slice(0, 2);
  const fixed = {
    HOME: home, CFFIXED_USER_HOME: home, USERPROFILE: home, HOMEDRIVE: drive, HOMEPATH: home.slice(2),
    APPDATA: roaming, LOCALAPPDATA: local, TEMP: temp, TMP: temp, TMPDIR: temp,
    SAS_REQUIRE_ISOLATED_HOME: '1', SAS_CORE_TEST_LAB_ROOT: labRoot,
  };
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (Object.hasOwn(fixed, key.toUpperCase()) || /^(ONEDRIVE|XDG_|SAS_CORE_TEST_RUNNER_LAB_ROOT$)/i.test(key)) {
      delete env[key];
    }
  }
  Object.assign(env, fixed);
  const identity = fs.statSync(labRoot, { bigint: true });
  function cleanup() {
    const now = fs.statSync(labRoot, { bigint: true });
    if (fs.realpathSync.native(labRoot) !== labRoot || now.dev !== identity.dev || now.ino !== identity.ino) {
      throw new Error('the Windows lab root changed identity');
    }
    fs.rmSync(labRoot, { recursive: true });
  }
  return { env, home, labRoot, cleanup };
}

module.exports = { makeIsolatedEngineTestEnv, makeWindowsCoreLabEnv, seedPluginList, extractKnownPluginList, engineSettingsPath, describeSeed };

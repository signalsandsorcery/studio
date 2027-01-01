const fs = require('node:fs');
const path = require('node:path');
const { hasPayloadList, privateReleaseStep } = require('./private-release-step');
const { assertSimulacrumStage } = require('./simulacrum-stage');

/** What a package is missing when its folder was never staged. Without the first, the app says so and does not start. */
const STAGED_PARTS = {
  'sas-core': 'the audio engine',
  ffmpeg: 'ffmpeg',
  'synth-presets': 'the synth presets',
  'presets/Simulacrum': "the default synth's presets",
  'audio-tool': 'the audio tool',
  'stem-splitter': 'the stem splitter',
};

const absentParts = (projectDir) => Object.entries(STAGED_PARTS)
  .filter(([folder]) => !fs.existsSync(path.join(projectDir, 'resources', folder)))
  .map(([folder, what]) => `${what} (resources/${folder})`);

/** A checkout of the public source: it is packaged as it is, and one line names what is not in it. */
function sayPublic(projectDir, skipped) {
  console.log(`  • packaging from the public source: skipped ${skipped}`);
  const absent = absentParts(projectDir);
  if (absent.length > 0) console.log(`  • not staged, so not in this package: ${absent.join(', ')}`);
}

/** The payload lists hold the programs only. The presets are the same on every system, and without them few sounds are left. */
function assertPresets(projectDir) {
  if (!fs.existsSync(path.join(projectDir, 'resources', 'synth-presets', 'PRESET_VERSION'))) {
    throw new Error(`Not staged: ${STAGED_PARTS['synth-presets']} (resources/synth-presets)`);
  }
  assertSimulacrumStage({ resources: path.join(projectDir, 'resources') });
}

module.exports = async function (context) {
  const projectDir = path.resolve(__dirname, '..');
  if (context?.electronPlatformName === 'linux') {
    // The install folder is /opt/<product name>, and only the release scripts set it (release-linux-deb.js,
    // release-linux-appimage.js): a direct `electron-builder --linux` would install to '/opt/Signals & Sorcery', where
    // Chromium's sandbox fallback cannot start the app. Refused here, before anything is packaged.
    const { LINUX_INSTALL_NAME } = require('./release-linux-deb');
    const productName = context?.packager?.appInfo?.productName;
    if (productName !== LINUX_INSTALL_NAME) {
      throw new Error(`A Linux build installs to /opt/${productName}, not /opt/${LINUX_INSTALL_NAME}: ` +
        'build through npm run release:linux-deb or release:linux-appimage');
    }
    // Linux x64 ships the reviewed payload (scripts/linux-payload.json), not the macOS arm64 stage; the build must
    // still descend from the payload's reviewed Studio base.
    if (!hasPayloadList('linux')) return sayPublic(projectDir, 'the release checks');
    const linux = require('./stage-linux-payload');
    linux.assertDescendsFrom(projectDir, linux.loadPayload().selection.studioCommit);
    linux.assertLinuxStage({ appRoot: projectDir });
    require('./release-folders').assertReleaseFolders({ root: path.join(projectDir, 'resources') });
    assertPresets(projectDir);
    return;
  }
  if (context?.electronPlatformName === 'win32') {
    // Windows x64 ships the reviewed payload (scripts/windows-payload.json) in resources/sas-core/win32-x64; the build
    // must descend from the payload's reviewed Studio base.
    if (!hasPayloadList('windows')) return sayPublic(projectDir, 'the release checks');
    const win = require('./stage-windows-payload');
    require('./stage-linux-payload').assertDescendsFrom(projectDir, win.loadPayload().selection.studioCommit);
    win.assertWindowsStage({ appRoot: projectDir });
    assertPresets(projectDir);
    return;
  }
  const contract = privateReleaseStep('rust-release-contract');
  const stems = privateReleaseStep('stage-stem-splitter-models');
  if (!contract) {
    return sayPublic(projectDir, 'the release checks, the stem models and signing');
  }
  contract.assertReleaseResources(projectDir);
  if (context?.electronPlatformName === 'darwin') {
    if (!stems) throw new Error('A release build needs stage-stem-splitter-models.js');
    stems.assertDarwinStemModelStage(projectDir);
    assertSimulacrumStage({ resources: path.join(projectDir, 'resources') });
  }
};

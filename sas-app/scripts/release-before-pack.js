const fs = require('node:fs');
const path = require('node:path');
const { privateReleaseStep } = require('./private-release-step');

/** What a package is missing when its folder was never staged. Without the first, the app says so and does not start. */
const STAGED_PARTS = {
  'sas-core': 'the audio engine',
  ffmpeg: 'ffmpeg',
  'synth-presets': 'the synth presets',
  'audio-tool': 'the audio tool',
  'stem-splitter': 'the stem splitter',
};

module.exports = async function (context) {
  const projectDir = path.resolve(__dirname, '..');
  require('./trial-panels').assertNoTrial(path.join(projectDir, 'dist'));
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
    const linux = require('./stage-linux-payload');
    linux.assertDescendsFrom(projectDir, linux.loadPayload().selection.studioCommit);
    linux.assertLinuxStage({ appRoot: projectDir });
    return;
  }
  if (context?.electronPlatformName === 'win32') {
    // Windows x64 ships the reviewed payload (scripts/windows-payload.json) in resources/sas-core/win32-x64; the build
    // must descend from the payload's reviewed Studio base.
    const win = require('./stage-windows-payload');
    require('./stage-linux-payload').assertDescendsFrom(projectDir, win.loadPayload().selection.studioCommit);
    win.assertWindowsStage({ appRoot: projectDir });
    return;
  }
  const contract = privateReleaseStep('rust-release-contract');
  const stems = privateReleaseStep('stage-stem-splitter-models');
  if (!contract) {
    console.log('  • packaging from the public source: skipped the release checks, the stem models and signing');
    const absent = Object.entries(STAGED_PARTS).filter(([folder]) => !fs.existsSync(path.join(projectDir, 'resources', folder)));
    if (absent.length > 0) console.log(`  • not staged, so not in this package: ${absent.map(([folder, what]) => `${what} (resources/${folder})`).join(', ')}`);
    return;
  }
  contract.assertReleaseResources(projectDir);
  if (context?.electronPlatformName === 'darwin') {
    if (!stems) throw new Error('A release build needs stage-stem-splitter-models.js');
    stems.assertDarwinStemModelStage(projectDir);
  }
};

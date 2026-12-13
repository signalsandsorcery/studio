const path = require('node:path');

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
  require('./rust-release-contract').assertReleaseResources(projectDir);
  if (context?.electronPlatformName === 'darwin') {
    require('./stage-stem-splitter-models').assertDarwinStemModelStage(projectDir);
  }
};

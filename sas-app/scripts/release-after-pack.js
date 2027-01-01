const path = require('path');
const { hasPayloadList, privateReleaseStep } = require('./private-release-step');
const { assertStagePath, regular } = require('./stage-files');
const { assertSimulacrumStage } = require('./simulacrum-stage');

function assertPackagedNotices(resources) {
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const packaged = path.join(resources, 'notices', name);
    assertStagePath(resources, packaged);
    const source = path.resolve(__dirname, '../..', name);
    if (!regular(packaged).equals(regular(source))) throw new Error(`Packaged notice differs from release source: ${name}`);
  }
}

/**
 * Setting Electron's switches (package.json, electronFuses) changes a signed file, and macOS on Apple silicon ends a program
 * whose signature does not fit. A release is signed after that; an app that nobody signs is signed locally by the builder.
 */
function signLocallyAfterFuses(packager) {
  packager.config.electronFuses = { ...packager.config.electronFuses, resetAdHocDarwinSignature: true };
}

module.exports = async function (context) {
  await require('./fix-python-framework').default(context);
  if (context.electronPlatformName === 'linux') {
    // Linux x64 (electron-builder Arch.x64 = 1): the packed resources must hold exactly the reviewed payload.
    if (context.arch !== 1) throw new Error('The Linux package is x64 only');
    const resources = path.join(context.appOutDir, 'resources');
    if (hasPayloadList('linux')) {
      require('./stage-linux-payload').assertLinuxStage({ resources });
      require('./release-folders').assertReleaseFolders({ root: resources });
      assertSimulacrumStage({ resources });
    }
    assertPackagedNotices(resources);
    return;
  }
  if (context.electronPlatformName === 'win32') {
    // Windows x64 (unsigned for now): the packed resources must hold exactly the reviewed payload, and no other arch.
    if (context.arch !== 1) throw new Error('The Windows package is x64 only');
    const resources = path.join(context.appOutDir, 'resources');
    if (hasPayloadList('windows')) {
      require('./stage-windows-payload').assertWindowsStage({ resources });
      assertSimulacrumStage({ resources });
      const fs = require('fs');
      const arches = fs.readdirSync(path.join(resources, 'sas-core'));
      if (arches.length !== 1 || arches[0] !== 'win32-x64') throw new Error(`The Windows package carries other sas-core folders: ${arches.join(', ')}`);
    } // public source: release-before-pack.js said what is not in it
    assertPackagedNotices(resources);
    return;
  }
  if (context.electronPlatformName !== 'darwin' || context.arch !== 3) throw new Error('Rust package requires macOS arm64');
  const publicSource = !privateReleaseStep('rust-release-contract');
  if (publicSource || context.packager?.platformSpecificBuildOptions?.identity === null) signLocallyAfterFuses(context.packager);
  if (publicSource) {
    assertPackagedNotices(path.join(context.appOutDir, 'Signals & Sorcery.app/Contents/Resources'));
    return; // public source: release-before-pack.js said that signing is skipped
  }
  const resources = path.join(context.appOutDir, 'Signals & Sorcery.app/Contents/Resources');
  assertSimulacrumStage({ resources });
  require('./release-native-signing').signNativeResources(path.resolve(__dirname, '..'), resources);
};

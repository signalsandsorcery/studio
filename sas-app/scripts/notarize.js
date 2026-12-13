const { notarize } = require('@electron/notarize');

exports.default = async function notarizing(context) {
  const { electronPlatformName, appOutDir } = context;
  if (electronPlatformName !== 'darwin') {
    return;
  }

  const appName = context.packager.appInfo.productFilename;

  console.log('Starting notarization process...');
  console.log(`App: ${appName}`);
  console.log(`App path: ${appOutDir}/${appName}.app`);

  return await notarize({
    tool: 'notarytool',
    appBundleId: 'com.stevehiehn.signals-and-sorcery',
    appPath: `${appOutDir}/${appName}.app`,
    keychainProfile: 'notarytool-password',
  });
};

module.exports = async function (context) {
  const path = require('path');
  if (context.electronPlatformName === 'linux' || context.electronPlatformName === 'win32') return; // unsigned; release-after-pack.js verified its payload
  if (!require('./private-release-step').privateReleaseStep('rust-release-contract')) return; // public source: nothing was signed
  require('./release-native-signing').verifyPackaged(path.resolve(__dirname, '..'), path.join(context.appOutDir, 'Signals & Sorcery.app'));
};

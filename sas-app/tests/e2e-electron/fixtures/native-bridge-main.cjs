'use strict';
// Copied alone into a disposable profile. Never import Studio's main process.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = fs.realpathSync(__dirname);
const env = process.env;
if (env.STUDIO_NATIVE_BRIDGE !== '1' || env.SAS_REQUIRE_ISOLATED_HOME !== '1' ||
    env.SAS_TRIAL_NO_CPP_PLUGIN_SCAN !== '1' || env.SAS_TRIAL_NO_CORE_PLUGIN_SCAN !== '1' ||
    !path.basename(root).startsWith('sas-native-bridge-') || process.cwd() !== root ||
    env.HOME !== path.join(root, 'home') || env.CFFIXED_USER_HOME !== env.HOME ||
    env.TMPDIR !== path.join(root, 'temp')) throw Error('Unsafe bridge harness profile');

const { app, BrowserWindow, ipcMain, session } = require('electron');
app.enableSandbox();
app.disableHardwareAcceleration();
app.setName('Studio Bridge Regression');
const paths = ['home', 'appData', 'userData', 'sessionData', 'temp', 'crashDumps', 'logs'];
for (const name of paths) {
  const target = path.join(root, name);
  if (fs.realpathSync(target) !== target) throw Error('Unexpected profile link');
  if (name === 'logs') app.setAppLogsPath(target);
  else app.setPath(name, target);
}

// If the driver exits without closing the window, this test process still exits.
setTimeout(() => app.exit(1), 60_000).unref();
let win;
app.whenReady().then(async () => {
  app.dock?.hide();
  for (const name of paths) {
    if (app.getPath(name) !== path.join(root, name)) throw Error('Unexpected Electron ' + name);
  }
  const partition = session.fromPartition('bridge-regression', { cache: false });
  if (partition.isPersistent() || partition.getStoragePath()) throw Error('Persistent renderer storage');
  const allowed = new Set(['index.html', 'shim.js'].map(file => pathToFileURL(path.join(root, file)).href));
  partition.webRequest.onBeforeRequest((req, done) => done({ cancel: !allowed.has(req.url) }));
  partition.setPermissionCheckHandler(() => false);
  partition.setPermissionRequestHandler((_sender, _permission, respond) => respond(false));
  partition.on('will-download', event => event.preventDefault());
  win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(root, 'preload.cjs'), session: partition,
      contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-redirect', event => event.preventDefault());

  // Capture only the IPC calls under test, and answer from synthetic data.
  // The renderer cannot read this main-process log or the expected arguments.
  const replies = JSON.parse(fs.readFileSync(path.join(root, 'replies.json'), 'utf8'));
  const calls = globalThis.bridgeCalls = [];
  for (const [channel, reply] of Object.entries(replies)) {
    ipcMain.handle(channel, (event, ...args) => {
      if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
        throw Error('Unexpected bridge caller');
      }
      calls.push([channel, ...args]);
      if (channel === 'arrangement:play' || channel === 'arrangement:stop') {
        event.sender.send('engine:arrangementStateChanged', { property: 'playing', value: channel === 'arrangement:play' });
      }
      return reply;
    });
  }
  await win.loadFile(path.join(root, 'index.html'));
}).catch(error => {
  console.error(error);
  app.exit(1);
});

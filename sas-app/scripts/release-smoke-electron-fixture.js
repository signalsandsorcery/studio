'use strict';
// Owned fixture payload. Never imported by the candidate. No Electron import on require.
const path = require('node:path');
function specification(env) {
  const id = env.SAS_FIXTURE_ID;
  if (!/^[0-9a-f]{32}$/.test(id || '') || env.SAS_FIXTURE_REVIEWED !== '1') throw Error('Fixture review/id required');
  const root = `/private/tmp/sas-electron-fixture-${id}/runtime`;
  const domain = `org.sas.ownedfixture.f${id}`;
  if (env.HOME !== `${root}/home` || env.CFFIXED_USER_HOME !== env.HOME || env.TMPDIR !== `${root}/tmp`) throw Error('Fixture environment mismatch');
  const paths = {home:env.HOME, appData:`${root}/appData`, userData:`${root}/userData`, sessionData:`${root}/sessionData`, temp:env.TMPDIR, crashDumps:`${root}/crashDumps`, logs:`${root}/logs`};
  const operation = env.SAS_FIXTURE_OPERATION;
  if (!['paths','storage','early-exit'].includes(operation)) throw Error('Unknown fixture operation');
  return {id,root,domain,paths,operation,key:`OwnedFixture_${id}`};
}
async function exercise(electron, spec, io) {
  const {app, BrowserWindow} = electron;
  io.mark('before-path-configuration');
  app.setName(spec.domain);
  for (const [key,value] of Object.entries(spec.paths)) {
    if (key === 'logs') app.setAppLogsPath(value); else app.setPath(key,value);
  }
  app.commandLine.appendSwitch('disk-cache-dir', `${spec.root}/cache`);
  io.mark('before-ready');
  await app.whenReady();
  for (const [key,value] of Object.entries(spec.paths)) if (app.getPath(key) !== value) throw Error(`Path mismatch ${key}`);
  io.mark('after-ready');
  if (spec.operation === 'early-exit') {
    io.mark('before-owned-child-spawn');
    await io.spawnChild(spec);
    io.mark('after-owned-child-spawn');
  } else if (spec.operation === 'storage') {
    io.mark('before-window');
    const win = new BrowserWindow({show:false, webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true}});
    const ses = win.webContents.session;
    ses.webRequest.onBeforeRequest((details,callback) => callback({cancel: !details.url.startsWith('file:') && !details.url.startsWith('data:')}));
    win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
    win.webContents.on('will-navigate', event => event.preventDefault());
    if (ses.getStoragePath() !== spec.paths.sessionData) throw Error('Session path mismatch');
    io.mark('before-local-page');
    await win.loadFile(`${spec.root}/fixture.html`);
    io.mark('before-local-storage');
    const value = await win.webContents.executeJavaScript(`localStorage.setItem(${JSON.stringify(spec.key)},${JSON.stringify(spec.id)});localStorage.getItem(${JSON.stringify(spec.key)})`);
    if (value !== spec.id) throw Error('Owned storage readback mismatch');
    ses.flushStorageData();
    io.mark('after-local-storage');
    win.destroy();
  }
  io.mark('operation-returned'); // observation only; NOT a confinement/passing receipt
  app.exit(0);
}
function main() {
  const fs = require('node:fs');
  const spec = specification(process.env);
  // Every component must preexist as an owned nonlink private directory. No mkdir fallback.
  for (const value of [path.dirname(spec.root),spec.root,...Object.values(spec.paths),`${spec.root}/cache`,`${spec.root}/witness`]) {
    const st = fs.lstatSync(value);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o077) || fs.realpathSync(value) !== value) throw Error('Unsafe fixture directory');
  }
  const io = {spawnChild: s => new Promise((resolve,reject) => {
    const child = require('node:child_process').spawn('/usr/bin/python3',[`${path.dirname(s.root)}/control/child.py`,s.id],{cwd:s.root,env:process.env,detached:false,stdio:'ignore',shell:false});
    child.once('error',reject);child.once('spawn',()=>{child.unref();resolve();});
  }),mark: name => fs.writeFileSync(`${spec.root}/witness/${name}`, `${spec.id}\n`, {flag:'wx',mode:0o600})};
  io.mark('before-electron-import');
  const electron = require('electron');
  exercise(electron,spec,io).catch(error => { io.mark('operation-failed'); console.error(error.message); electron.app.exit(1); });
}
if (require.main === module) main();
module.exports = {specification,exercise};

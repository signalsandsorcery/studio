import * as fs from 'fs';
import { randomBytes, createHash } from 'crypto';
import type { SmokeContract, SmokeBootstrapIdentity } from '../packaged-smoke-contract';
export function smokeFixture(): { contract: SmokeContract; env: NodeJS.ProcessEnv; identity: SmokeBootstrapIdentity; dispose(): void } {
  const token = randomBytes(16).toString('hex');
  const runtime = `/private/tmp/sas-packaged-smoke-${token}`;
  const control = `/private/tmp/sas-smoke-control-${token}`;
  fs.mkdirSync(runtime, { mode: 0o700 }); fs.mkdirSync(control, { mode: 0o700 });
  const root = fs.lstatSync(runtime);
  const home = `${runtime}/home`; const appData = `${home}/Library/Application Support`; const userData = `${appData}/signals-and-sorcery`;
  const paths = { home, appData, userData, logs: `${userData}/logs`, projects: `${userData}/projects`, cache: `${userData}/render-cache`, tmp: `${runtime}/tmp` };
  const initialDirectories = ['home', 'home/Library', 'home/Library/Application Support', 'home/Library/Application Support/signals-and-sorcery', 'home/Library/Application Support/signals-and-sorcery/logs', 'home/Library/Application Support/signals-and-sorcery/projects', 'home/Library/Application Support/signals-and-sorcery/render-cache', 'tmp'];
  for (const name of initialDirectories) fs.mkdirSync(`${runtime}/${name}`, { mode: 0o700 });
  const app = `${control}/candidate/Signals & Sorcery.app`;
  const helperDir = `${app}/Contents/Resources/release-smoke/arm64`;
  fs.mkdirSync(helperDir, { recursive: true });
  fs.writeFileSync(`${helperDir}/owned-process-metadata`, 'mock-unexecuted-helper', { mode: 0o755 });
  fs.writeFileSync(`${helperDir}/staged-from.json`, '{}');
  const metadataHelper = { schema: 1 as const, relativePath: 'release-smoke/arm64/owned-process-metadata' as const, sha256: createHash('sha256').update('mock-unexecuted-helper').digest('hex'), stageReceiptSha256: createHash('sha256').update('{}').digest('hex') };
  const executable = `${app}/Contents/MacOS/Signals & Sorcery`;
  const contract: SmokeContract = { metadataHelper, schema: 1, kind: 'sas-packaged-smoke', nonce: 'a'.repeat(64), runtime, control, app, executable, ack: `${control}/bootstrap-ready.json`, paths, ports: { api: 21843, engine: 21850, mcp: 21870 }, auth: { scheme: 'hmac-sha256-connection-v1', key: 'b'.repeat(64) }, claim: { uid: root.uid, launcherPid: 4321, dev: root.dev, ino: root.ino, rootWasEmpty: true, initialDirectories }, engine: { kind: 'core', selection: 'default', executable: `${app}/Contents/Resources/sas-core/arm64/sas-core` }, policy: { noInstalledPlugins: true, noLegacyEngine: true, dummyDevice: true, loopbackOnly: true, noPortFallback: true } };
  const file = `${control}/bootstrap-contract.json`;
  fs.writeFileSync(file, JSON.stringify(contract), { flag: 'wx', mode: 0o400 });
  const env = { SAS_PACKAGED_SMOKE: '1', SAS_PACKAGED_SMOKE_ROOT: runtime, SAS_PACKAGED_SMOKE_CONTRACT: file, HOME: home, CFFIXED_USER_HOME: home, TMPDIR: paths.tmp, ELECTRON_USER_DATA_PATH: userData, SAS_REQUIRE_ISOLATED_HOME: '1', SAS_ENGINE_DUMMY_DEVICE: '1', SAS_API_PORT: '21843', SAS_AUDIO_ENGINE_PORT: '21850', SAS_NATIVE_MCP_PORT: '21870', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', NODE_ENV: 'production', DISABLE_ANALYTICS: 'true', SAS_TRIAL_NO_CORE_PLUGIN_SCAN: '1' };
  return { contract, env, identity: { uid: root.uid, pid: 1234, execPath: executable, resourcesPath: `${app}/Contents/Resources` }, dispose: () => { fs.rmSync(runtime, { recursive: true, force: true }); fs.rmSync(control, { recursive: true, force: true }); } };
}

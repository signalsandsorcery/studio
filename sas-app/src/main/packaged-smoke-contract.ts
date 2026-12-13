/** Join-v2 bootstrap inspection. No Electron, storage, network or launch on import. */
import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { metadataHelperSchema, validateMetadataHelperFiles } from './services/owned-process-metadata';
import { smokeLayout, type SmokeLayout } from './packaged-smoke-guard';

const directoryNames = [
  'home', 'home/Library', 'home/Library/Application Support',
  'home/Library/Application Support/signals-and-sorcery',
  'home/Library/Application Support/signals-and-sorcery/logs',
  'home/Library/Application Support/signals-and-sorcery/projects',
  'home/Library/Application Support/signals-and-sorcery/render-cache', 'tmp',
] as const;
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.object({
  metadataHelper: metadataHelperSchema,
  schema: z.literal(1), kind: z.literal('sas-packaged-smoke'), nonce: hex,
  runtime: z.string(), control: z.string(), app: z.string(), executable: z.string(), ack: z.string(),
  paths: z.object({ home: z.string(), appData: z.string(), userData: z.string(), logs: z.string(), projects: z.string(), cache: z.string(), tmp: z.string() }).strict(),
  ports: z.object({ api: z.literal(21843), engine: z.literal(21850), mcp: z.literal(21870) }).strict(),
  auth: z.object({ scheme: z.literal('hmac-sha256-connection-v1'), key: hex }).strict(),
  claim: z.object({ uid: z.number().int().nonnegative(), launcherPid: z.number().int().min(2), dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative(), rootWasEmpty: z.literal(true), initialDirectories: z.array(z.string()) }).strict(),
  engine: z.object({ kind: z.literal('core'), selection: z.literal('default'), executable: z.string() }).strict(),
  policy: z.object({ noInstalledPlugins: z.literal(true), noLegacyEngine: z.literal(true), dummyDevice: z.literal(true), loopbackOnly: z.literal(true), noPortFallback: z.literal(true) }).strict(),
}).strict();
export type SmokeContract = z.infer<typeof schema>;
export interface SmokeBootstrapIdentity {
  uid: number; pid: number; execPath: string; resourcesPath: string;
}
export interface ValidatedSmokeContract {
  readonly contract: SmokeContract;
  readonly layout: SmokeLayout;
  readonly contractFile: string;
}
function requireThat(ok: unknown): asserts ok {
  if (!ok) throw new Error('PACKAGED_SMOKE_CONTRACT_REFUSED');
}

/**
 * S-871 P12: the one OS-injected env key the packaged smoke admits, and its exact value shape: `0x<uid>:<encoding>:<region>`,
 * the uid in upper-case hex, the other two upper-case hex (`0x0`, `0x52`) or plain decimal. Observed: `0x1F5:0:0` inside the
 * confined packaged smoke (no readable user preferences), `0x1F5:0x0:0x52` in an ordinary login.
 */
export const CF_TEXT_ENCODING_KEY = '__CF_USER_TEXT_ENCODING';
export const CF_TEXT_ENCODING_VALUE = /^0x[0-9A-F]{1,8}(?::(?:0x[0-9A-F]{1,8}|[0-9]{1,10})){2}$/;

/** Pure shape/identity validation. The executable identity comes from the running process, never env. */
export function validateSmokeContract(value: unknown, env: NodeJS.ProcessEnv, identity: SmokeBootstrapIdentity): ValidatedSmokeContract {
  const { SAS_PACKAGED_SMOKE_CONTRACT: contractFile, ...layoutEnv } = env;
  const layout = smokeLayout(layoutEnv);
  requireThat(layout);
  const fixed: Record<string, string> = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', NODE_ENV: 'production', DISABLE_ANALYTICS: 'true', SAS_TRIAL_NO_CORE_PLUGIN_SCAN: '1' };
  for (const [key, value] of Object.entries(fixed)) requireThat(env[key] === value);
  const allowed = new Set([...Object.keys(fixed), 'SAS_PACKAGED_SMOKE', 'SAS_PACKAGED_SMOKE_ROOT', 'SAS_PACKAGED_SMOKE_CONTRACT', 'HOME', 'CFFIXED_USER_HOME', 'TMPDIR', 'ELECTRON_USER_DATA_PATH', 'SAS_REQUIRE_ISOLATED_HOME', 'SAS_ENGINE_DUMMY_DEVICE', 'SAS_API_PORT', 'SAS_AUDIO_ENGINE_PORT', 'SAS_NATIVE_MCP_PORT']);
  requireThat(Object.keys(env).every(key => allowed.has(key) || key === CF_TEXT_ENCODING_KEY));
  // S-871 P12: CoreFoundation in Electron itself sets this before any app code runs (even from an empty env), so it is
  // always present on macOS. Admitted only with its exact OS shape: three hex fields, nothing else.
  requireThat(env[CF_TEXT_ENCODING_KEY] === undefined || CF_TEXT_ENCODING_VALUE.test(env[CF_TEXT_ENCODING_KEY] as string));

  const control = layout.root.replace('/sas-packaged-smoke-', '/sas-smoke-control-');
  requireThat(contractFile === `${control}/bootstrap-contract.json`);
  const parsed = schema.safeParse(value);
  requireThat(parsed.success);
  const c = parsed.data;
  requireThat(c.runtime === layout.root && c.control === control && c.ack === `${control}/bootstrap-ready.json`);
  requireThat(c.claim.uid === identity.uid && c.claim.launcherPid !== identity.pid);
  requireThat(c.executable === identity.execPath && path.normalize(c.executable) === c.executable);
  requireThat(c.app.endsWith('.app') && c.executable === `${c.app}/Contents/MacOS/Signals & Sorcery`);
  requireThat(identity.resourcesPath === `${c.app}/Contents/Resources` && c.engine.executable === `${identity.resourcesPath}/sas-core/arm64/sas-core`);
  const expected = { home: layout.home, appData: layout.appData, userData: layout.userData, logs: layout.logs, projects: layout.projects, cache: layout.cache, tmp: layout.temp };
  for (const key of Object.keys(expected) as Array<keyof typeof expected>) requireThat(c.paths[key] === expected[key]);
  requireThat(JSON.stringify(c.claim.initialDirectories) === JSON.stringify(directoryNames));
  requireThat(c.auth.key !== c.nonce);
  for (const field of [c.paths, c.ports, c.auth, c.claim.initialDirectories, c.claim, c.engine, c.metadataHelper, c.policy, c]) Object.freeze(field);
  return Object.freeze({ contract: c, layout, contractFile });
}

function privateDirectory(directory: string, uid: number): fs.Stats {
  const stat = fs.lstatSync(directory);
  requireThat(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === uid && (stat.mode & 0o777) === 0o700);
  requireThat(fs.realpathSync(directory) === directory);
  return stat;
}

/** Inspect only the agreed direct scratch paths, then exactly the initialized directory tree. */
export function readSmokeContract(env: NodeJS.ProcessEnv, identity: SmokeBootstrapIdentity): ValidatedSmokeContract {
  const { SAS_PACKAGED_SMOKE_CONTRACT: file, ...layoutEnv } = env;
  const layout = smokeLayout(layoutEnv);
  requireThat(layout);
  const control = layout.root.replace('/sas-packaged-smoke-', '/sas-smoke-control-');
  requireThat(file === `${control}/bootstrap-contract.json`);
  privateDirectory(control, identity.uid);
  const root = privateDirectory(layout.root, identity.uid);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let value: unknown;
  try {
    const stat = fs.fstatSync(fd);
    requireThat(stat.isFile() && stat.nlink === 1 && stat.uid === identity.uid && (stat.mode & 0o777) === 0o400 && stat.size <= 65536);
    try { value = JSON.parse(fs.readFileSync(fd, 'utf8')); } catch { throw new Error('PACKAGED_SMOKE_CONTRACT_REFUSED'); }
  } finally { fs.closeSync(fd); }
  const result = validateSmokeContract(value, env, identity);
  validateMetadataHelperFiles(identity.resourcesPath, result.contract.metadataHelper);
  requireThat(root.dev === result.contract.claim.dev && root.ino === result.contract.claim.ino);
  // No blanket allowance for early Chromium files: reviewed initial layout only.
  for (const relative of ['', ...directoryNames]) {
    const directory = relative ? `${layout.root}/${relative}` : layout.root;
    privateDirectory(directory, identity.uid);
    const expected = directoryNames.filter(name => path.posix.dirname(name) === (relative || '.')).map(name => path.posix.basename(name)).sort();
    requireThat(JSON.stringify(fs.readdirSync(directory).sort()) === JSON.stringify(expected));
  }
  return result;
}

/** Consume only after validation; wx refuses reused control roots and symlink markers. */
export function claimSmokeBootstrap(validated: ValidatedSmokeContract, identity: SmokeBootstrapIdentity): void {
  const c = validated.contract;
  privateDirectory(c.control, identity.uid);
  const root = privateDirectory(c.runtime, identity.uid);
  requireThat(root.dev === c.claim.dev && root.ino === c.claim.ino && c.claim.uid === identity.uid);
  fs.writeFileSync(`${c.control}/bootstrap-claimed.json`, JSON.stringify({ schema: 1, nonce: c.nonce, pid: identity.pid, dev: root.dev, ino: root.ino }), { flag: 'wx', mode: 0o400 });
}

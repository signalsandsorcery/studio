/** @jest-environment node */
import * as fs from 'fs';
import { readSmokeContract, validateSmokeContract, claimSmokeBootstrap } from '../packaged-smoke-contract';
import { smokeFixture } from './smoke-contract-fixture';
import { notOnWindows } from '../../test/helpers/not-on-windows';

const itOnMac = notOnWindows('the packaged smoke is a macOS tool');
let fixture: ReturnType<typeof smokeFixture>;
beforeEach(() => { fixture = smokeFixture(); });
afterEach(() => { fixture.dispose(); });
itOnMac('accepts exact initialized private layout and consumes the claim once', () => {
  const validated = readSmokeContract(fixture.env, fixture.identity);
  expect(validated.layout.projects).toBe(fixture.contract.paths.projects);
  claimSmokeBootstrap(validated, fixture.identity);
  expect(() => claimSmokeBootstrap(validated, fixture.identity)).toThrow();
  const claim = fs.readFileSync(`${fixture.contract.control}/bootstrap-claimed.json`, 'utf8');
  expect(claim).not.toContain(fixture.contract.auth.key);
});
test.each(['nonce', 'port', 'path', 'executable', 'root identity', 'extra file', 'symlink', 'permissions'])('refuses %s mismatch', mismatch => {
  const { contract: c, env, identity } = fixture;
  switch (mismatch) {
    case 'nonce': c.nonce = 'bad'; break;
    case 'port': Object.assign(c.ports, { api: 9998 }); break;
    case 'path': c.paths.tmp += '/extra'; break;
    case 'executable': c.executable = '/private/tmp/other'; break;
    case 'root identity': c.claim.ino++; break;
    case 'extra file': fs.writeFileSync(`${c.paths.tmp}/stale`, 'x'); break;
    case 'symlink': fs.rmdirSync(c.paths.cache); fs.symlinkSync(c.paths.logs, c.paths.cache); break;
    case 'permissions': fs.chmodSync(c.paths.home, 0o755); break;
  }
  fs.chmodSync(env.SAS_PACKAGED_SMOKE_CONTRACT!, 0o600);
  fs.writeFileSync(env.SAS_PACKAGED_SMOKE_CONTRACT!, JSON.stringify(c));
  fs.chmodSync(env.SAS_PACKAGED_SMOKE_CONTRACT!, 0o400);
  expect(() => readSmokeContract(env, identity)).toThrow('PACKAGED_SMOKE_CONTRACT_REFUSED');
});
test('rejects swapped contract, reused key/nonce and extra schema fields without echoing secrets', () => {
  const { contract, env, identity } = fixture;
  expect(() => validateSmokeContract({ ...contract, nonce: contract.auth.key }, env, identity)).toThrow('PACKAGED_SMOKE_CONTRACT_REFUSED');
  expect(() => validateSmokeContract({ ...contract, unexpected: contract.auth.key }, env, identity)).toThrow('PACKAGED_SMOKE_CONTRACT_REFUSED');
  expect(() => readSmokeContract({ ...env, SAS_PACKAGED_SMOKE_CONTRACT: '/private/tmp/foreign.json' }, identity)).toThrow('PACKAGED_SMOKE_CONTRACT_REFUSED');
});

test.each(['unknown key','wrong path','noncanonical path','bad hash'])('rejects helper descriptor %s',mode=>{
 const helper={...fixture.contract.metadataHelper};
 if(mode==='unknown key')Object.assign(helper,{fallback:'/bin/ps'});
 if(mode==='wrong path')Object.assign(helper,{relativePath:'other/helper'});
 if(mode==='noncanonical path')Object.assign(helper,{relativePath:'release-smoke/arm64/../arm64/owned-process-metadata'});
 if(mode==='bad hash')helper.sha256='bad';
 expect(()=>validateSmokeContract({...fixture.contract,metadataHelper:helper},fixture.env,fixture.identity)).toThrow('CONTRACT_REFUSED');
});
itOnMac('bootstrap rejects helper bytes different from the approved descriptor',()=>{
 fs.appendFileSync(`${fixture.identity.resourcesPath}/${fixture.contract.metadataHelper.relativePath}`,'changed');
 expect(()=>readSmokeContract(fixture.env,fixture.identity)).toThrow('METADATA_REFUSED');
});


test('old join without mandatory descriptor is refused with no schema fallback',()=>{
 const { metadataHelper, ...old } = fixture.contract; void metadataHelper;
 expect(()=>validateSmokeContract(old,fixture.env,fixture.identity)).toThrow('CONTRACT_REFUSED');
});
// S-871 P12: Electron's CoreFoundation sets __CF_USER_TEXT_ENCODING itself (observed 0x1F5:0x0:0x52 on Mac A, even from
// an empty env), so every real packaged launch carries it. Only that key, only that exact shape.
itOnMac('S-871 P12 admits the OS __CF_USER_TEXT_ENCODING in its real shape', () => {
  // 0x1F5:0:0 is the value the app saw inside the confined packaged smoke on Mac A (2026-11-26).
  for (const value of ['0x1F5:0:0', '0x1F5:0x0:0x52', '0x0:0x0:0x0', '0x1F5:0x8000100:0x52', '0x1F5:0:0x52']) {
    expect(readSmokeContract({ ...fixture.env, __CF_USER_TEXT_ENCODING: value }, fixture.identity).contract.nonce).toBe(fixture.contract.nonce);
  }
});
test.each([
  ['lower-case hex', '0x1f5:0x0:0x52'], ['two fields', '0x1F5:0x0'], ['four fields', '0x1F5:0x0:0x52:0x1'], ['no 0x', '1F5:0:52'],
  ['trailing newline', '0x1F5:0x0:0x52\n'], ['embedded path', '0x1F5:0x0:/tmp/x'], ['empty', ''], ['overlong field', '0x123456789:0x0:0x52'],
  ['leading space', ' 0x1F5:0x0:0x52'], ['decimal uid', '501:0:0'], ['signed field', '0x1F5:-1:0'], ['overlong decimal', '0x1F5:12345678901:0'], ['hex digits without 0x', '0x1F5:A:0'],
])('S-871 P12 refuses __CF_USER_TEXT_ENCODING with %s', (_name, value) => {
  expect(() => readSmokeContract({ ...fixture.env, __CF_USER_TEXT_ENCODING: value }, fixture.identity)).toThrow('PACKAGED_SMOKE_CONTRACT_REFUSED');
});
test.each(['__CF_USER_TEXT_ENCODING_X', '__CF_USER_TEXT_ENCODIN', 'CF_USER_TEXT_ENCODING', 'SDKROOT', 'CPATH', 'LIBRARY_PATH', 'MANPATH', 'LC_CTYPE', '__PYVENV_LAUNCHER__'])(
  'S-871 P12 still refuses the near-miss / interpreter-injected key %s', key => {
    expect(() => readSmokeContract({ ...fixture.env, __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x52', [key]: '0x1F5:0x0:0x52' }, fixture.identity)).toThrow('PACKAGED_SMOKE_CONTRACT_REFUSED');
  });

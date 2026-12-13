// #526: the strict codec-table parser both Linux build inventories record their protocol kinds through.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { CODEC_PATH, parseProtocolKinds, protocolAtCommit, checkHostCoversCore } = require('../linux-protocol-kinds');

const REAL = fs.readFileSync(path.join(__dirname, 'fixtures/summoner-proto-codec-kinds.rs'), 'utf8');

test('reads the real codec table (core cccde029): 36 kinds in table order, with their codes', () => {
  const kinds = parseProtocolKinds(REAL);
  assert.equal(kinds.length, 36);
  assert.deepEqual(kinds[0], ['hello', 1]);
  assert.deepEqual(kinds.find(k => k[0] === 'chain.finalizeRender'), ['chain.finalizeRender', 36]);
  assert.deepEqual(kinds.at(-1), ['scanned', 65]);
  assert.equal(new Set(kinds.map(k => k[1])).size, 36);
});

for (const [name, change, expected] of [
  ['a missing KINDS block', s => s.replace('pub const KINDS: &[(&str, u16)] = &[', 'pub const KIND_LIST: &[(&str, u16)] = &['), /exactly one 'pub const KINDS/],
  ['a missing kind module', s => s.replace('pub mod kind {', 'pub mod kinds {'), /exactly one 'pub mod kind \{'/],
  ['an unclosed KINDS block', s => s.replace(/\n\];\n?$/, '\n'), /is not closed/],
  ['an entry that is not ("name", kind::CONST)', s => s.replace('    ("ping", kind::PING),', '    ("ping", 2),'), /unexpected line in KINDS/],
  ['a computed constant', s => s.replace('    pub const PING: u16 = 2;', '    pub const PING: u16 = 1 + 1;'), /unexpected line in the kind module/],
  ['a kind with no constant', s => s.replace('    ("ping", kind::PING),', '    ("ping", kind::PONG),'), /kind::PONG, which has no constant/],
  ['a name listed twice', s => s.replace('    ("ping", kind::PING),', '    ("hello", kind::PING),'), /'hello' is listed twice/],
  ['a constant listed twice', s => s.replace('    ("ping", kind::PING),', '    ("ping", kind::HELLO),'), /kind::HELLO is listed twice/],
  ['two constants with one code', s => s.replace('    pub const PING: u16 = 2;', '    pub const PING: u16 = 1;'), /code 1 is used by two/],
  ['an empty table', s => s.replace(/(pub const KINDS: &\[\(&str, u16\)\] = &\[\n)[\s\S]*?\n\];/, '$1];'), /KINDS is empty/],
]) {
  test(`refuses ${name}`, () => {
    const changed = change(REAL);
    assert.notEqual(changed, REAL);
    assert.throws(() => parseProtocolKinds(changed), expected);
  });
}

test('reads the table as committed at the commit, and refuses a checkout at another commit', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protocol-kinds-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid',
    '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(dir, path.dirname(CODEC_PATH)), { recursive: true });
  fs.writeFileSync(path.join(dir, CODEC_PATH), REAL);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'one');
  const one = git('rev-parse', 'HEAD');
  // The working tree is never read: an uncommitted edit changes nothing.
  fs.writeFileSync(path.join(dir, CODEC_PATH), 'garbage');
  const block = protocolAtCommit(dir, one);
  assert.equal(block.source, CODEC_PATH);
  assert.equal(block.commit, one);
  assert.equal(block.kinds.length, 36);
  git('commit', '-q', '-am', 'two');
  assert.throws(() => protocolAtCommit(dir, one), /source-commit mismatch/);
  assert.throws(() => protocolAtCommit(dir, '0'.repeat(40)), /has no commit/);
  assert.throws(() => protocolAtCommit(dir, 'HEAD'), /not a 40-hex commit/);
});

test('host covers core: a superset with equal codes passes; a missing kind or a code mismatch is named', () => {
  const core = [['hello', 1], ['chain.finalizeRender', 36]];
  checkHostCoversCore(core, [...core, ['chain.prepareFresh', 37]]);
  assert.throws(() => checkHostCoversCore(core, [['hello', 1]]), /lacks protocol kinds its core uses: chain\.finalizeRender/);
  assert.throws(() => checkHostCoversCore(core, [['hello', 1], ['chain.finalizeRender', 35]]), /chain\.finalizeRender \(core 36, host 35\)/);
  assert.throws(() => checkHostCoversCore([], core), /core inventory lacks/);
  assert.throws(() => checkHostCoversCore(core, undefined), /host inventory lacks/);
});

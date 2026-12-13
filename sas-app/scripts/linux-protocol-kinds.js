'use strict';
/**
 * The plugin-host protocol's frame kinds, read from summoner-proto's codec table at an exact commit (#526).
 *
 * The core and the plugin host each compile `KINDS: &[(&str, u16)]` in from their own revision of
 * `crates/summoner-proto/src/codec.rs`: the core at its commit, the host at its child's core pin. A release pair is
 * staged only when the host's table covers the core's, name AND code (plan-linux-core-stage.js). Both build inventories
 * record their table through this one parser, so neither side keeps a hand list.
 *
 * Strict and fail closed: exactly one `pub mod kind { ... }` block of `pub const NAME: u16 = N;` lines and exactly one
 * `pub const KINDS: &[(&str, u16)] = &[ ... ];` block of `("wire.name", kind::NAME),` lines; anything else inside
 * either block (other than blank lines, `//` comments and doc comments), a repeated name, constant or code, or a
 * `kind::NAME` with no constant is refused. No pattern is run over the rest of the file.
 *
 * Written for Node 12 as well (the native Linux host producer's Node), so no optional chaining or `??`.
 *
 *   node scripts/linux-protocol-kinds.js --git <repo> <commit>   # prints { source, sourceSha256, commit, kinds }
 */
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const CODEC_PATH = 'crates/summoner-proto/src/codec.rs';
const COMMIT = /^[a-f0-9]{40}$/;
const NAME = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;

function fail(why) {
  throw new Error(`summoner-proto codec table: ${why}`);
}

/** The lines strictly between `opener` (one line, exactly once) and the first line that is exactly `closer`. */
function block(lines, opener, closer) {
  const starts = [];
  lines.forEach((line, i) => {
    if (line === opener) starts.push(i);
  });
  if (starts.length !== 1) fail(`expected exactly one '${opener}' line, found ${starts.length}`);
  const end = lines.indexOf(closer, starts[0] + 1);
  if (end < 0) fail(`'${opener}' is not closed by '${closer}'`);
  return lines.slice(starts[0] + 1, end);
}

function ignorable(line) {
  const t = line.trim();
  return t === '' || t.startsWith('//');
}

/** `[[name, code], ...]` in table order from codec.rs text. */
function parseProtocolKinds(text) {
  if (typeof text !== 'string') fail('no source text');
  const lines = text.split('\n').map((line) => line.replace(/\r$/, ''));

  const constants = new Map();
  const codes = new Set();
  for (const line of block(lines, 'pub mod kind {', '}')) {
    if (ignorable(line)) continue;
    const m = /^ {4}pub const ([A-Z][A-Z0-9_]*): u16 = (0|[1-9][0-9]{0,4});$/.exec(line);
    if (!m) fail(`unexpected line in the kind module: ${JSON.stringify(line)}`);
    const code = Number(m[2]);
    if (code > 0xffff) fail(`kind::${m[1]} = ${code} is not a u16`);
    if (constants.has(m[1])) fail(`kind::${m[1]} is defined twice`);
    if (codes.has(code)) fail(`code ${code} is used by two kind constants`);
    constants.set(m[1], code);
    codes.add(code);
  }

  const kinds = [];
  const names = new Set();
  const used = new Set();
  for (const line of block(lines, 'pub const KINDS: &[(&str, u16)] = &[', '];')) {
    if (ignorable(line)) continue;
    const m = /^ {4}\("([^"\\]+)", kind::([A-Z][A-Z0-9_]*)\),$/.exec(line);
    if (!m) fail(`unexpected line in KINDS: ${JSON.stringify(line)}`);
    const name = m[1];
    if (!NAME.test(name)) fail(`'${name}' is not a wire name`);
    if (!constants.has(m[2])) fail(`KINDS names kind::${m[2]}, which has no constant`);
    if (names.has(name)) fail(`'${name}' is listed twice`);
    if (used.has(m[2])) fail(`kind::${m[2]} is listed twice`);
    names.add(name);
    used.add(m[2]);
    kinds.push([name, constants.get(m[2])]);
  }
  if (kinds.length === 0) fail('KINDS is empty');
  return kinds;
}

/**
 * The inventory block: codec.rs as committed at `commit` in `repo` (git, never the working tree). The repo's HEAD must
 * be that commit (the checkout the binary was built from), or it is refused: a source-commit mismatch.
 */
function protocolAtCommit(repo, commit) {
  if (!COMMIT.test(commit || '')) fail(`not a 40-hex commit: ${commit}`);
  const env = Object.assign({}, process.env, { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' });
  const git = (args) => execFileSync('git', ['-C', repo].concat(args), { env, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  let resolved;
  let head;
  try {
    resolved = git(['rev-parse', '--verify', `${commit}^{commit}`]).toString().trim();
    head = git(['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim();
  } catch (error) {
    fail(`${repo} has no commit ${commit}`);
  }
  if (resolved !== commit) fail(`${repo} resolves ${commit} to ${resolved}`);
  if (head !== commit) fail(`source-commit mismatch: ${repo} is at ${head}, not ${commit}`);
  let bytes;
  try {
    bytes = git(['show', `${commit}:${CODEC_PATH}`]);
  } catch (error) {
    fail(`${commit} has no ${CODEC_PATH}`);
  }
  return {
    source: CODEC_PATH,
    commit,
    sourceSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    kinds: parseProtocolKinds(bytes.toString('utf8')),
  };
}

/**
 * The host must cover the core: every core kind present in the host's table with the same code (#526). Extra host
 * kinds (a newer proto) are allowed. Throws naming every missing or different kind.
 */
function checkHostCoversCore(coreKinds, hostKinds) {
  const valid = (kinds) => Array.isArray(kinds) && kinds.length > 0 &&
    kinds.every((k) => Array.isArray(k) && k.length === 2 && typeof k[0] === 'string' && Number.isInteger(k[1]));
  if (!valid(coreKinds)) throw new Error('Linux core inventory lacks its protocol kinds');
  if (!valid(hostKinds)) throw new Error('Linux host inventory lacks its protocol kinds');
  const host = new Map(hostKinds);
  const missing = coreKinds.filter((k) => !host.has(k[0])).map((k) => k[0]);
  const differing = coreKinds.filter((k) => host.has(k[0]) && host.get(k[0]) !== k[1])
    .map((k) => `${k[0]} (core ${k[1]}, host ${host.get(k[0])})`);
  if (missing.length > 0) throw new Error(`Linux host lacks protocol kinds its core uses: ${missing.join(', ')}`);
  if (differing.length > 0) throw new Error(`Linux host protocol kind codes differ from its core's: ${differing.join(', ')}`);
}

module.exports = { CODEC_PATH, parseProtocolKinds, protocolAtCommit, checkHostCoversCore };

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 3 || args[0] !== '--git') {
    process.stderr.write('usage: linux-protocol-kinds.js --git <repo> <commit>\n');
    process.exit(2);
  }
  try {
    process.stdout.write(JSON.stringify(protocolAtCommit(args[1], args[2])) + '\n');
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
}

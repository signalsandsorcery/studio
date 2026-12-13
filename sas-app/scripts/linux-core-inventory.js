/**
 * The Linux core inventory that scripts/linux-payload.json pins, from one same-run production capture:
 *
 *   node scripts/linux-core-inventory.js --source <core checkout> --target <production target dir> \
 *     --receipt <capture dir> --commit <expected core commit>  > core-inventory.json
 *
 * The capture is what the reviewed capture helper records around the unmodified tools/build-production.sh: the
 * source and input hashes before and after, the guarded Cargo argv, the recipe-issued build ID, Cargo's JSON messages
 * and the output hashes. read-linux-core-build-inventory.js (unchanged) checks it and returns the inventory. Run it
 * where the capture's paths are the ones Cargo recorded (the build's own namespace): the messages name the executable
 * by its absolute path.
 */
const fs = require('node:fs');
const path = require('node:path');
const { readLinuxCoreBuildInventory } = require('./read-linux-core-build-inventory');

function digests(file) {
  return Object.fromEntries(fs.readFileSync(file, 'utf8').trim().split('\n').map(line => {
    const m = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
    if (!m) throw new Error(`Not a sha256sum line in ${file}: ${line}`);
    return [m[2], m[1]];
  }));
}

/** The verifier's arguments from a capture receipt directory. */
function captureFromReceipt({ source, target, receipt, commit }) {
  const read = name => fs.readFileSync(path.join(receipt, name), 'utf8');
  const [head, tree] = read('source-before').trim().split('\n');
  const unchanged = read('source-before') === read('source-after') && read('inputs-before') === read('inputs-after');
  const inputs = digests(path.join(receipt, 'inputs-before'));
  const outputs = digests(path.join(receipt, 'outputs.sha256'));
  const expected = { commit, lockSha256: inputs['Cargo.lock'], recipeSha256: inputs['tools/build-production.sh'] };
  return {
    tree,
    args: {
      expected,
      cargoMessages: path.join(receipt, 'cargo.jsonl'),
      capture: {
        source: { root: source, commit: head, lockSha256: expected.lockSha256, recipeSha256: expected.recipeSha256, cleanBefore: unchanged, cleanAfter: unchanged },
        invocation: {
          targetDir: target, rustcHost: 'x86_64-unknown-linux-gnu', buildId: read('build-id').trim(),
          argv: fs.readFileSync(path.join(receipt, 'argv.nul')).toString().split('\0').filter(Boolean),
        },
        outputs: { cargoMessagesSha256: digests(path.join(receipt, 'cargo.sha256'))['cargo.jsonl'], elfSha256: outputs['sas-core'], buildIdSha256: outputs['sas-core.build-id'] },
      },
    },
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opt = name => {
    const i = args.indexOf(`--${name}`);
    if (i < 0 || !args[i + 1]) {
      console.error('usage: linux-core-inventory.js --source <dir> --target <dir> --receipt <dir> --commit <sha>');
      process.exit(2);
    }
    return args[i + 1];
  };
  const { args: verifierArgs } = captureFromReceipt({ source: opt('source'), target: opt('target'), receipt: opt('receipt'), commit: opt('commit') });
  process.stdout.write(JSON.stringify(readLinuxCoreBuildInventory(verifierArgs), null, 2) + '\n');
}

module.exports = { captureFromReceipt };

/**
 * S-550 tests: a FAKE `sas-convert` (the core half is not built in this tree). It is a Node script with this
 * process's node in its shebang. `edit-json` writes a canned edit-json/1 for the fixture's Edit; `plan` copies the
 * run's `plan/` into a capture folder (so tests read exactly what stage A wrote) and prints a convert-report/1 stub.
 * Its behaviour is set by env: SAS_FAKE_CAPTURE (folder), SAS_FAKE_EDIT_JSON (the JSON to write), SAS_FAKE_FAIL
 * (`edit-json` or `plan`: exit 3), SAS_FAKE_CHMOD_ROOT (a folder to chmod 0500 during `plan`: the cleanup fails).
 */
import * as fs from 'fs';
import * as path from 'path';

const SCRIPT = String.raw`
const fs = require('fs');
const path = require('path');
const [cmd, ...rest] = process.argv.slice(2);
const arg = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : null; };
fs.appendFileSync(path.join(process.env.SAS_FAKE_CAPTURE, 'calls.log'), JSON.stringify([cmd, ...rest]) + '\n');
if (process.env.SAS_FAKE_FAIL === cmd) { process.stderr.write('fake failure'); process.exit(3); }
if (cmd === 'edit-json') {
  fs.writeFileSync(arg('--out'), process.env.SAS_FAKE_EDIT_JSON || JSON.stringify({ schema: 'edit-json/1', tracks: [] }), { flag: 'wx' });
  process.exit(0);
}
if (cmd === 'plan') {
  const plan = arg('--plan');
  const cap = path.join(process.env.SAS_FAKE_CAPTURE, 'plan');
  // B1 probe: what stage B would check (modes, the plan's runId against its folder's name).
  const run = path.dirname(plan);
  const root = path.dirname(run);
  const mode = (p) => (fs.lstatSync(p).mode & 0o777).toString(8);
  fs.writeFileSync(path.join(process.env.SAS_FAKE_CAPTURE, 'b1.json'), JSON.stringify({
    plan, run, root, rootMode: mode(root), runMode: mode(run), rootIsLink: fs.lstatSync(root).isSymbolicLink(),
    planRunId: JSON.parse(fs.readFileSync(path.join(plan, 'plan.json'), 'utf8')).runId,
    protectedRoots: JSON.parse(fs.readFileSync(path.join(plan, 'plan.json'), 'utf8')).protectedRoots,
  }));
  fs.cpSync(plan, cap, { recursive: true });
  fs.cpSync(path.join(path.dirname(plan), 'files'), path.join(process.env.SAS_FAKE_CAPTURE, 'files'), { recursive: true });
  if (process.env.SAS_FAKE_CHMOD_ROOT) fs.chmodSync(process.env.SAS_FAKE_CHMOD_ROOT, 0o500);
  const dry = rest.includes('--dry-run');
  if (!dry) fs.mkdirSync(arg('--dest'));
  process.stdout.write(JSON.stringify({ schema: 'convert-report/1', dryRun: dry, verify: dry ? 'not run' : 'ok' }));
  process.exit(0);
}
process.exit(2);
`;

/** Write the fake into `dir`; returns its path. */
export function writeFakeSasConvert(dir: string): string {
  const p = path.join(dir, 'sas-convert');
  fs.writeFileSync(p, `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
  return p;
}

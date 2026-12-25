/**
 * @jest-environment node
 *
 * E12 (Steve, D-861): the .deb's after-install block, run for real under bash with stub getent / usermod / id on PATH
 * (and the limits folder moved to a temp dir): it writes the audio group's memory-lock limit, and it calls usermod
 * only for an existing regular account (uid 1000-59999, not root) whose name or uid matches exactly what sudo or
 * pkexec gave. A hostile or odd SUDO_USER, a missing user, root or a system account gets the printed command instead.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

const posixIt = notOnWindows('it is a script of the Linux package');
const TEMPLATE = path.join(__dirname, '..', '..', 'build', 'linux', 'after-install.tpl');
const MARK = '# --- Signals & Sorcery (E12)';

const PASSWD = [
  'root:x:0:0:root:/root:/bin/bash',
  'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin',
  'alice:x:1000:1000:Alice:/home/alice:/bin/bash',
  'bob:x:1001:1001:Bob:/home/bob:/bin/bash',
  // Real accounts whose names fall outside the portable set: never passed to usermod even though they exist.
  'eve;id:x:1002:1002:Odd:/home/eve:/bin/bash',
  'Carol:x:1003:1003:Upper:/home/carol:/bin/bash',
  'nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin',
].join('\n');

interface Run { usermod: string[]; out: string; limits: string | null; dropin: string | null; systemctl: string[] }

function run(env: Record<string, string>, opts: { audioGroup?: boolean; inAudio?: string[]; systemd?: boolean } = {}): Run {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deb-postinst-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(dir, 'limits.d'));
    fs.mkdirSync(path.join(dir, 'etc-systemd-system'));
    if (opts.systemd !== false) fs.mkdirSync(path.join(dir, 'run-systemd-system'));
    fs.writeFileSync(path.join(dir, 'passwd'), PASSWD + '\n');
    const audio = opts.audioGroup === false ? '' : `audio:x:29:${(opts.inAudio ?? []).join(',')}`;
    fs.writeFileSync(path.join(dir, 'group'), audio + '\n');
    const stub = (name: string, body: string): void => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    // getent passwd|group [--] KEY: by name, or by uid for passwd (as the real one does).
    stub('getent', `db=$1; shift; [ "$1" = -- ] && shift; key=$1
f="${dir}/$db"; [ -n "$key" ] || exit 2
awk -F: -v k="$key" '$1==k || ($3==k && k ~ /^[0-9]+$/) {print; found=1} END {exit !found}' "$f"`);
    stub('usermod', `printf '%s\\n' "$*" >> "${dir}/usermod.log"`);
    stub('systemctl', `printf '%s\\n' "$*" >> "${dir}/systemctl.log"`);
    stub('id', `[ "$1" = -nG ] || exit 1; shift; [ "$1" = -- ] && shift
grep -q "^$1:" "${dir}/passwd" || exit 1
g=$(awk -F: '$1=="audio" {print $4}' "${dir}/group" | tr ',' '\\n' | grep -qx "$1" && echo " audio"); echo "$1$g"`);
    const text = fs.readFileSync(TEMPLATE, 'utf8');
    const block = text.slice(text.indexOf(MARK))
      .split('/etc/security/limits.d').join(path.join(dir, 'limits.d'))
      .split('/etc/systemd/system').join(path.join(dir, 'etc-systemd-system'))
      .split('/run/systemd/system').join(path.join(dir, 'run-systemd-system'));
    const script = path.join(dir, 'block.sh');
    fs.writeFileSync(script, block);
    const out = execFileSync('bash', [script], { env: { PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: 'utf8' });
    const log = path.join(dir, 'usermod.log');
    const limits = path.join(dir, 'limits.d', '95-signals-and-sorcery.conf');
    const dropin = path.join(dir, 'etc-systemd-system', 'user@.service.d', '90-signals-and-sorcery.conf');
    const sysctl = path.join(dir, 'systemctl.log');
    return {
      usermod: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [],
      out,
      limits: fs.existsSync(limits) ? fs.readFileSync(limits, 'utf8') : null,
      dropin: fs.existsSync(dropin) ? fs.readFileSync(dropin, 'utf8') : null,
      systemctl: fs.existsSync(sysctl) ? fs.readFileSync(sysctl, 'utf8').trim().split('\n') : [],
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('the .deb after-install: the audio group and its memory-lock limit (E12, D-861)', () => {
  posixIt('writes the limit and adds the sudo user', () => {
    const r = run({ SUDO_USER: 'alice' });
    expect(r.limits).toContain('@audio - memlock unlimited');
    expect(r.limits).toContain('@audio - rtprio 95');
    expect(r.usermod).toEqual(['-aG audio -- alice']);
    expect(r.out).toContain('added alice to the audio group');
  });

  posixIt('raises every user manager\'s limit, bounded at 4 GiB, and reloads systemd when it runs', () => {
    const r = run({ SUDO_USER: 'alice' });
    expect(r.dropin).toContain('[Service]\nLimitMEMLOCK=4G\n');
    expect(r.dropin).not.toMatch(/infinity/i);
    expect(r.systemctl).toEqual(['daemon-reload']);
    const noSystemd = run({ SUDO_USER: 'alice' }, { systemd: false });
    expect(noSystemd.dropin).toContain('LimitMEMLOCK=4G');
    expect(noSystemd.systemctl).toEqual([]);
  });

  posixIt('leaves a member alone, and adds the pkexec user by uid', () => {
    expect(run({ SUDO_USER: 'alice' }, { inAudio: ['alice'] }).usermod).toEqual([]);
    expect(run({ PKEXEC_UID: '1001' }).usermod).toEqual(['-aG audio -- bob']);
  });

  posixIt('never runs usermod for a hostile, odd, missing, root or system user: it prints the command', () => {
    for (const SUDO_USER of ['alice bob', 'alice;touch /tmp/pwned', '$(id)', '`id`', 'alice\nroot', '-aG', 'nosuch',
      'root', 'daemon', 'nobody', '0', '1000', 'Alice', '../alice', 'eve;id', 'Carol']) {
      const r = run({ SUDO_USER });
      expect([SUDO_USER, r.usermod]).toEqual([SUDO_USER, []]);
      expect(r.out).toContain('sudo usermod -aG audio $USER');
    }
    for (const PKEXEC_UID of ['0', '1', '65534', '1000;id', 'alice', '99999']) {
      expect([PKEXEC_UID, run({ PKEXEC_UID }).usermod]).toEqual([PKEXEC_UID, []]);
    }
    expect(run({}).usermod).toEqual([]);
    expect(run({ SUDO_USER: 'alice' }, { audioGroup: false }).usermod).toEqual([]);
  });
});

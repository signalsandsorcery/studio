'use strict';
// Pure Seatbelt policy shared by controls and candidate launcher. No process/filesystem effects.
const path = require('node:path');
const plan = require('./live-electron/core-proof-plan');
function requireThat(ok, message) { if (!ok) throw new Error(message); }
function portsFor(api) {
  const ports = { api, engine: api + 7, mcp: api + 27 };
  for (const [name, value] of Object.entries(plan.portsToCheck(ports))) {
    const why = plan.portViolation(name, value); requireThat(!why, why);
  }
  return ports;
}
function profileFor({ runtime, control, realHome, ports }) {
  // Scheme strings, not shell interpolation; escape user-supplied path characters.
  const quote = value => JSON.stringify(value);
  const aliases = value => [value, `/System/Volumes/Data${value}`];
  const protectedPaths = [realHome, '/Library/Audio/Plug-Ins'].flatMap(aliases);
  const allowed = Object.values(plan.portsToCheck(ports));
  // S-871 P12: the packaged core always serves its control socket beside TCP, at $TMPDIR/sas-core/<engine port>.sock
  // (sas-wire unix::socket_path; TMPDIR = <runtime>/tmp). Exactly that one path may be bound/accepted, nothing else.
  const coreSocket = path.join(runtime, 'tmp', 'sas-core', `${ports.engine}.sock`);
  const controlWrites = control ? ['process.log', 'bootstrap-claimed.json', 'bootstrap-ready.tmp', 'bootstrap-ready.json']
    .map(name => `(literal ${quote(path.join(control, name))})`).join(' ') : '';
  return `(version 1)
(allow default)
; Verified denial baseline: policy is installed before exec and inherited by descendants.
(deny file-read* file-write*
  ${protectedPaths.map(p => `(subpath ${quote(p)})`).join('\n  ')}
 )
; Client preferences: the broker is denied (both service names are used on macOS). CFPreferences tests this rule
; without triggering it and writes the plist in-process ("direct mode"): the real-home deny above and the write
; confinement below refuse that write. The kill acts only on a direct lookup of these names.
(deny mach-lookup (global-name "com.apple.cfprefsd.agent")
  (global-name "com.apple.cfprefsd.daemon") (with send-signal SIGKILL))
; No writes to the mounted bundle, real preferences, caches, or any other directory.
(deny file-write* (require-not (require-any
  (subpath ${quote(runtime)}) ${controlWrites} (literal "/dev/null"))))
; Seatbelt localhost denotes IPv4/IPv6 loopback. App endpoints still bind exactly 127.0.0.1.
; No wildcard ports, remote IP, DNS, other Unix network sockets, or unrelated local services.
(deny network-outbound (require-not (require-any
  ${allowed.map(p => `(remote ip "localhost:${p}")`).join('\n  ')})))
(deny network-inbound network-bind (require-not (require-any
  ${allowed.map(p => `(local ip "localhost:${p}")`).join('\n  ')}
  (local unix-socket (path-literal ${quote(coreSocket)})))))
`;
}
// D-690 (Steve): "Chromium sandbox off, smoke only". Seatbelt never nests (a second sandbox_apply is
// EPERM inside any outer profile), so under the outer profile above every Chromium helper dies at its own sandbox
// init. The packaged smoke therefore runs Chromium with its sandbox off, INSIDE the unchanged outer profile. These
// are the ONLY switches added, only by the smoke launcher (release-smoke-sandbox.launch) and the review fixture that
// stands in for it. The shipped app never passes them: release-smoke-chromium-sandbox.test.js pins that.
const SMOKE_ONLY_CHROMIUM_SWITCHES = Object.freeze(['--no-sandbox']);
/** Pure. The packaged smoke's app arguments: the smoke-only Chromium switches, then the owned storage roots. */
function smokeAppArgs({ userData, cache }) {
  requireThat(path.isAbsolute(userData || '') && path.isAbsolute(cache || ''), 'Absolute smoke storage roots required');
  return [...SMOKE_ONLY_CHROMIUM_SWITCHES, `--user-data-dir=${userData}`, `--disk-cache-dir=${cache}`];
}
module.exports = { profileFor, portsFor, requireThat, SMOKE_ONLY_CHROMIUM_SWITCHES, smokeAppArgs };

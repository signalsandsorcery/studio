#!/usr/bin/env node
/**
 * Preload <-> renderer IPC parity tripwire (audit APPM-080).
 *
 * Direction 1 (drift = runtime `undefined is not a function`):
 *   every `window.electronAPI.<ns>.<method>` call in src/renderer must have
 *   `<method>` present somewhere in src/preload/index.ts.
 * Direction 2 (drift = dead exposure):
 *   namespaces exposed in preload that no renderer file ever references.
 *
 * Heuristic text matching (no AST) — good enough as a tripwire; W5c's manual
 * audit (S4) verified zero drift, this guards the future. Report-only:
 * exits 1 only on Direction-1 drift.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PRELOAD = fs.readFileSync(path.join(ROOT, 'src/preload/index.ts'), 'utf8');

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      yield* walk(p);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      yield p;
    }
  }
}

// --- Direction 1: renderer usages vs preload text ---
const usageRe = /electronAPI\.(\w+)\.(\w+)/g;
const usages = new Map(); // "ns.method" -> [files]
for (const file of walk(path.join(ROOT, 'src/renderer'))) {
  const src = fs.readFileSync(file, 'utf8');
  let m;
  while ((m = usageRe.exec(src)) !== null) {
    const key = `${m[1]}.${m[2]}`;
    if (!usages.has(key)) usages.set(key, []);
    const rel = path.relative(ROOT, file);
    if (!usages.get(key).includes(rel)) usages.get(key).push(rel);
  }
}

const missing = [];
for (const [key, files] of usages) {
  const [ns, method] = key.split('.');
  // Loose check: method name must appear in preload at all. Namespace-level
  // false negatives are possible but a missing method name is hard drift.
  if (!PRELOAD.includes(method)) {
    missing.push({ key, ns, files: files.slice(0, 3) });
  }
}

// --- Direction 2: exposed namespaces nobody uses ---
// Top-level keys of the exposeInMainWorld object literal (2-space indent).
const nsRe = /^\s{2}(\w+):\s*\{/gm;
const exposed = new Set();
let n;
while ((n = nsRe.exec(PRELOAD)) !== null) exposed.add(n[1]);
const usedNs = new Set([...usages.keys()].map((k) => k.split('.')[0]));
const unusedNs = [...exposed].filter((ns) => !usedNs.has(ns));

console.log(`preload-parity: ${usages.size} distinct electronAPI.<ns>.<method> usages in renderer`);
console.log(`preload-parity: ${exposed.size} exposed top-level namespaces (heuristic)`);

if (missing.length) {
  console.error('\nDIRECTION-1 DRIFT (renderer calls with no preload counterpart):');
  for (const d of missing) console.error(`  ${d.key}  — used in ${d.files.join(', ')}`);
}
if (unusedNs.length) {
  console.log('\nDirection-2 candidates (exposed namespaces with zero renderer references — may be main-process/plugin-facing, verify before touching):');
  for (const ns of unusedNs) console.log(`  ${ns}`);
}
if (!missing.length) console.log('\nNo direction-1 drift. ✔');
process.exit(missing.length ? 1 : 0);

/**
 * Feature census compare (S-591): what a baseline census holds that the current one lost.
 *
 * LOSS (exit non-zero): an item keyed in the baseline is missing now, or it was downgraded:
 *  - static: a tool whose core class was 'core'/'as-is' is now 'unsupported'; a default-on panel is now opt-in;
 *    a tool covering an IPC channel or host method is gone from that entry;
 *  - live: a check that was PASS (or REFUSED-AS-DESIGNED) is now FAIL or missing; a PASS that is now REFUSED.
 * ADDED and CHANGED items are reported for review but never fail: a scrub may add, it must not lose.
 */

/** Each static section: how an item is keyed. Plain string lists key on themselves. */
const STATIC_SECTIONS = {
  tools: (t) => t.name,
  retiredTools: (s) => s,
  ipcChannels: (c) => c.channel,
  preloadApi: (s) => s,
  preloadInvokedChannels: (s) => s,
  hostMethods: (h) => h.method,
  panels: (p) => p.manifestExport,
  settingsSections: (s) => s,
  cliCommands: (s) => s,
  previewLimitations: (p) => p.id,
};

/** A downgrade of a kept item (null = none). */
function staticDowngrade(section, before, after) {
  if (section === 'tools' && before.core !== 'unsupported' && after.core === 'unsupported') {
    return `core class ${before.core} -> unsupported (${after.coreDetail ?? 'no family'})`;
  }
  if (section === 'panels' && before.defaultEnabled === true && after.defaultEnabled !== true) {
    return 'default-on panel is no longer on by default';
  }
  if ((section === 'ipcChannels' || section === 'hostMethods') && Array.isArray(before.tools)) {
    const lost = before.tools.filter((t) => !(after.tools ?? []).includes(t));
    if (lost.length > 0) return `tool twin(s) gone: ${lost.join(', ')}`;
  }
  return null;
}

function indexBy(list, key) {
  const map = new Map();
  for (const item of list ?? []) map.set(key(item), item);
  return map;
}

/**
 * Compare two static censuses. Returns { losses: string[], added: string[], changed: string[] }.
 * A section the baseline has and the current census lacks entirely is a loss of every item in it.
 */
function compareStatic(baseline, current) {
  const losses = [];
  const added = [];
  const changed = [];
  for (const [section, key] of Object.entries(STATIC_SECTIONS)) {
    if (!Array.isArray(baseline[section])) continue;
    const before = indexBy(baseline[section], key);
    const after = indexBy(current[section], key);
    for (const [k, item] of before) {
      if (!after.has(k)) {
        losses.push(`${section}: ${k} is missing`);
        continue;
      }
      const now = after.get(k);
      const down = typeof item === 'object' ? staticDowngrade(section, item, now) : null;
      if (down) losses.push(`${section}: ${k}: ${down}`);
      else if (JSON.stringify(item) !== JSON.stringify(now)) changed.push(`${section}: ${k}: ${JSON.stringify(item)} -> ${JSON.stringify(now)}`);
    }
    for (const k of after.keys()) if (!before.has(k)) added.push(`${section}: ${k}`);
  }
  return { losses, added, changed };
}

const KEPT = new Set(['PASS', 'REFUSED-AS-DESIGNED']);

/** Compare two live censuses (their `checks` arrays, keyed by id). */
function compareLive(baseline, current) {
  const losses = [];
  const added = [];
  const changed = [];
  const before = indexBy(baseline.checks, (c) => c.id);
  const after = indexBy(current.checks, (c) => c.id);
  for (const [id, b] of before) {
    const a = after.get(id);
    if (!a) {
      losses.push(`check ${id} is missing (was ${b.status})`);
      continue;
    }
    if (b.status === a.status) continue;
    if (KEPT.has(b.status) && (a.status === 'FAIL' || (b.status === 'PASS' && a.status === 'REFUSED-AS-DESIGNED'))) {
      losses.push(`check ${id}: ${b.status} -> ${a.status}${a.detail ? ` (${a.detail})` : ''}`);
    } else {
      changed.push(`check ${id}: ${b.status} -> ${a.status}`);
    }
  }
  for (const id of after.keys()) if (!before.has(id)) added.push(`check ${id}`);
  return { losses, added, changed };
}

module.exports = { STATIC_SECTIONS, compareStatic, compareLive };

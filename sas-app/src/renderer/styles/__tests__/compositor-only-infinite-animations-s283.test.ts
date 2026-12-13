/**
 * @jest-environment node
 *
 * S-283 guard — no stylesheet animates a NON-compositor property forever. An `infinite` animation of
 * `color` (the old CTA pulse) can't run on the compositor: Chromium restyles and repaints every frame
 * (60/s) for as long as it shows — measured at renderer ~7 % + GPU ~10 % of a core while the app sat
 * idle, and pausing that one animation took both to ~0. Infinite animations may move only `transform`
 * and `opacity`; anything else (color, border-color, background-position, box-shadow, width …) must be
 * finite. Covers every .css under src/renderer and the Tailwind theme's own keyframes.
 */
import * as fs from 'fs';
import * as path from 'path';

const COMPOSITOR_ONLY = new Set(['transform', 'opacity']);
const APP_ROOT = path.resolve(__dirname, '../../../..');

interface Offender {
  where: string;
  animation: string;
  props: string[];
}

const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** @keyframes name → the properties it animates. */
function keyframeProps(css: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const re = /@keyframes\s+([\w-]+)\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    let depth = 1;
    let i = re.lastIndex;
    const start = i;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    const body = css.slice(start, i - 1);
    const props = new Set<string>();
    for (const block of body.match(/\{[^{}]*\}/g) ?? []) {
      for (const d of block.slice(1, -1).split(';')) {
        const prop = d.split(':')[0]?.trim().toLowerCase();
        if (prop) props.add(prop);
      }
    }
    out.set(m[1], props);
  }
  return out;
}

/** Split an `animation` value on its top-level commas (not inside parentheses). */
function splitList(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Every infinite animation in a stylesheet whose keyframes touch a non-compositor property. */
export function infinitePaintAnimations(cssRaw: string, where: string, extraKeyframes?: Map<string, Set<string>>): Offender[] {
  const css = stripComments(cssRaw);
  const frames = new Map([...(extraKeyframes ?? new Map()), ...keyframeProps(css)]);
  const offenders: Offender[] = [];
  const cssNoKeyframes = css.replace(/@keyframes\s+[\w-]+\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '');
  for (const rule of cssNoKeyframes.match(/[^{}]+\{[^{}]*\}/g) ?? []) {
    const body = rule.slice(rule.indexOf('{') + 1, -1);
    const decls = new Map<string, string>();
    for (const d of body.split(';')) {
      const idx = d.indexOf(':');
      if (idx > 0) decls.set(d.slice(0, idx).trim().toLowerCase(), d.slice(idx + 1).trim());
    }
    const entries: Array<{ name: string | undefined; infinite: boolean }> = [];
    const shorthand = decls.get('animation');
    if (shorthand) {
      for (const one of splitList(shorthand)) {
        const tokens = one.split(/\s+/);
        entries.push({ name: tokens.find((t) => frames.has(t)), infinite: tokens.includes('infinite') });
      }
    }
    const names = decls.get('animation-name');
    if (names) {
      const counts = splitList(decls.get('animation-iteration-count') ?? '1');
      splitList(names).forEach((name, i) => entries.push({ name, infinite: (counts[i] ?? counts[counts.length - 1]) === 'infinite' }));
    }
    for (const e of entries) {
      if (!e.infinite || !e.name) continue;
      const props = [...(frames.get(e.name) ?? [])].filter((p) => !COMPOSITOR_ONLY.has(p));
      if (props.length > 0) offenders.push({ where: `${where}: ${rule.slice(0, rule.indexOf('{')).trim()}`, animation: e.name, props });
    }
  }
  return offenders;
}

function cssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '__tests__') out.push(...cssFiles(full));
    } else if (entry.name.endsWith('.css')) out.push(full);
  }
  return out;
}

describe('S-283: infinite animations are compositor-only', () => {
  it('every stylesheet under src/renderer', () => {
    const files = cssFiles(path.join(APP_ROOT, 'src/renderer'));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.flatMap((f) => infinitePaintAnimations(fs.readFileSync(f, 'utf8'), path.relative(APP_ROOT, f)));
    expect(offenders).toEqual([]);
  });

  it("the Tailwind theme's own animations", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const config = require(path.join(APP_ROOT, 'tailwind.config.js')) as {
      theme?: { extend?: { animation?: Record<string, string>; keyframes?: Record<string, Record<string, Record<string, string>>> } };
    };
    const animation = config.theme?.extend?.animation ?? {};
    const keyframes = config.theme?.extend?.keyframes ?? {};
    const offenders: Offender[] = [];
    for (const [key, value] of Object.entries(animation)) {
      const tokens = value.split(/\s+/);
      const name = tokens.find((t) => t in keyframes);
      if (!name || !tokens.includes('infinite')) continue;
      const props = [...new Set(Object.values(keyframes[name]).flatMap((step) => Object.keys(step)))].filter((p) => !COMPOSITOR_ONLY.has(p));
      if (props.length > 0) offenders.push({ where: `tailwind animate-${key}`, animation: name, props });
    }
    expect(offenders).toEqual([]);
  });

  it('the checker catches the old CTA pulse (an infinite color animation) and passes compositor-only ones', () => {
    const old = '@keyframes cta-pulse { 0%, 100% { color: #7C8A9A; } 50% { color: #6AF2C5; } } .animate-cta-pulse { animation: cta-pulse 2.5s ease-in-out infinite; }';
    expect(infinitePaintAnimations(old, 'old.css')).toEqual([{ where: 'old.css: .animate-cta-pulse', animation: 'cta-pulse', props: ['color'] }]);
    const longhand = '@keyframes s { to { background-position: 20px 0; } } .x { animation-name: s; animation-iteration-count: infinite; }';
    expect(infinitePaintAnimations(longhand, 'l.css')).toHaveLength(1);
    const ok = '@keyframes spin { to { transform: rotate(1turn); } } @keyframes fade { 50% { opacity: .5; } } .a { animation: spin 1s linear infinite, fade 2s infinite; }';
    expect(infinitePaintAnimations(ok, 'ok.css')).toEqual([]);
    const finite = '@keyframes p { 50% { color: red; } } .b { animation: p 2.5s ease-in-out 3; }';
    expect(infinitePaintAnimations(finite, 'f.css')).toEqual([]);
  });

  it('the S-283 changes: the CTA pulses 3× then rests at the accent; auth attention is opacity-only and finite; the stripes slide by transform', () => {
    const css = stripComments(fs.readFileSync(path.join(APP_ROOT, 'src/renderer/styles/index.css'), 'utf8'));
    const frames = keyframeProps(css);
    expect(css).toMatch(/\.animate-cta-pulse\s*\{\s*color:\s*#6AF2C5;\s*animation:\s*cta-pulse 2\.5s ease-in-out 3;\s*\}/);
    expect([...(frames.get('auth-attention-pulse') ?? [])]).toEqual(['opacity']);
    expect(css).toMatch(/\.animate-auth-attention\s*\{\s*animation:\s*auth-attention-pulse 2\.5s ease-in-out 3;\s*\}/);
    expect([...(frames.get('progress-stripe-shift') ?? [])]).toEqual(['transform']);
    expect(css).toMatch(/\.animate-progress-stripes::before\s*\{\s*animation:\s*progress-stripe-shift 0\.5s linear infinite;\s*\}/);
  });
});

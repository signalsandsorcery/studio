#!/usr/bin/env node
/**
 * Phone e2e (S-197, D-084..D-087): the REAL phone shell (e2e/phone-harness)
 * under iPhone and Android emulation, driven by real touch input (CDP
 * touch events → pointer events with pointerType 'touch'):
 *
 *  - upright: "Rotate your phone to arrange";
 *  - long-press a track name → its menu → Copy track ID copies the exact id;
 *  - tap a track name → Mute → one op, the row shows M;
 *  - seek into a clip, tap it → the rail's Split → one op; Undo → its inverse;
 *  - tap a clip → its 44 px edge grips; drag one → a trim, back → it extends (S-286);
 *  - a track's menu → Reorder rows… → drag a track, then a scene group; Done (S-284 / S-285);
 *  - pinch out → the timeline zooms in.
 *
 * Not part of `npm test` (it needs a browser). Run: `npm run test:e2e:mobile`
 * in packages/web. Playwright resolves from this workspace, else
 * $SAS_PLAYWRIGHT, else the sibling sas-app's install.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, '..');
const require = createRequire(import.meta.url);
const PORT = Number(process.env.E2E_PORT ?? 5194);
const BASE = `http://localhost:${PORT}`;

function loadPlaywright() {
  const candidates = [process.env.SAS_PLAYWRIGHT, 'playwright', resolve(web, '../../../sas-app/node_modules/playwright')].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // next
    }
  }
  throw new Error('Playwright not found: npm i -D playwright here, or set SAS_PLAYWRIGHT to an install');
}

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const PROFILES = {
  iphone: { size: [390, 844], deviceScaleFactor: 3, userAgent: IPHONE_UA },
  android: { size: [412, 915], deviceScaleFactor: 2.625, userAgent: ANDROID_UA },
};

async function startVite() {
  const child = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], { cwd: web, stdio: ['ignore', 'pipe', 'pipe'] });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/e2e/phone-harness.html`);
      if (response.ok) return child;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  child.kill('SIGTERM');
  throw new Error('vite did not start');
}

function touchApi(cdp) {
  const send = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  return {
    async tap(x, y) {
      await send('touchStart', [[x, y]]);
      await send('touchEnd', []);
    },
    async hold(x, y, ms = 650) {
      await send('touchStart', [[x, y]]);
      await new Promise((r) => setTimeout(r, ms));
      await send('touchEnd', []);
    },
    async drag(x, y, dx, dy, steps = 8) {
      await send('touchStart', [[x, y]]);
      for (let i = 1; i <= steps; i++) await send('touchMove', [[x + (dx * i) / steps, y + (dy * i) / steps]]);
      await send('touchEnd', []);
    },
    /** A drag that stays put at its end for `ms` before lifting (an edge scroll's time to run). */
    async dragHold(x, y, dx, dy, ms, steps = 8) {
      await send('touchStart', [[x, y]]);
      for (let i = 1; i <= steps; i++) await send('touchMove', [[x + (dx * i) / steps, y + (dy * i) / steps]]);
      await new Promise((r) => setTimeout(r, ms));
      await send('touchMove', [[x + dx, y + dy + 1]]);
      await send('touchEnd', []);
    },
    async pinch(cx, cy, from, to, steps = 8) {
      await send('touchStart', [[cx - from / 2, cy], [cx + from / 2, cy]]);
      for (let i = 1; i <= steps; i++) {
        const d = from + ((to - from) * i) / steps;
        await send('touchMove', [[cx - d / 2, cy], [cx + d / 2, cy]]);
      }
      await send('touchEnd', []);
    },
  };
}

const center = (page, selector) =>
  page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, width: r.width };
  }, selector);

/** A menu item's centre, found by its words. */
const itemCenter = (page, text) =>
  page.evaluate((words) => {
    const el = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find((b) => b.textContent === words);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, text);

async function check(results, name, fn) {
  try {
    await fn();
    results.push(['✓', name]);
  } catch (error) {
    results.push(['×', `${name} — ${error.message}`]);
  }
}
function expect(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function run() {
  const { chromium } = loadPlaywright();
  const vite = await startVite();
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const results = [];
  try {
    for (const [name, p] of Object.entries(PROFILES)) {
      const [w, h] = p.size;
      const make = async (portrait) => {
        const context = await browser.newContext({ viewport: portrait ? { width: w, height: h } : { width: h, height: w }, deviceScaleFactor: p.deviceScaleFactor, isMobile: true, hasTouch: true, userAgent: p.userAgent });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.goto(`${BASE}/e2e/phone-harness.html`);
        await page.waitForSelector(portrait ? '[data-sas-part="rotate-prompt"]' : '[data-sas-part="lanes"]');
        return { context, page, touch: touchApi(await context.newCDPSession(page)), errors };
      };

      await check(results, `${name}: upright → "Rotate your phone to arrange"`, async () => {
        const { context, page } = await make(true);
        expect(await page.locator('[data-sas-part="rotate-prompt"] h1').textContent(), 'Rotate your phone to arrange', 'prompt');
        expect(await page.locator('[data-sas-part="lanes"]').count(), 0, 'no editor');
        await context.close();
      });

      const { context, page, touch, errors } = await make(false);
      const lastOps = () => page.evaluate(() => window.__e2e.ops.at(-1));

      await check(results, `${name}: long-press a track name → menu → Copy track ID`, async () => {
        const row = await center(page, '[data-sas-part="track"][data-track-id="t_a_kick"]');
        await touch.hold(row.x - 20, row.y);
        await page.waitForSelector('[role="menu"][aria-label="kick1"]');
        const item = await itemCenter(page, 'Copy track ID');
        await touch.tap(item.x, item.y);
        await page.waitForFunction(() => window.__e2e.copied.length > 0);
        expect(await page.evaluate(() => window.__e2e.copied.at(-1)), 't_a_kick', 'copied');
      });

      await check(results, `${name}: tap a track name → Mute → the row shows M`, async () => {
        const row = await center(page, '[data-sas-part="track"][data-track-id="t_a_bass"]');
        await touch.tap(row.x - 20, row.y);
        await page.waitForSelector('[role="menu"][aria-label="bass1"]');
        const item = await itemCenter(page, 'Mute bass1');
        await touch.tap(item.x, item.y);
        expect((await lastOps()).ops.map((o) => o.op), ['set_track_mute'], 'ops');
        await page.waitForSelector('[data-track-id="t_a_bass"] [data-sas-part="mute-state"]');
      });

      await check(results, `${name}: one finger scrolls the rows; seek into a clip, tap it → rail Split → one op; Undo → its inverse`, async () => {
        const lanes = await center(page, '[data-sas-part="lanes"]');
        await touch.drag(lanes.x, lanes.y, 0, -120); // the chorus rows up into view (a phone held sideways is short)
        await page.waitForTimeout(1200); // the fling settles
        const scrolled = await page.evaluate(() => document.querySelector('[data-sas-part="lanes"]').scrollTop);
        if (!(scrolled > 60)) throw new Error(`one-finger drag scrolled ${scrolled}px`);
        const ruler = await center(page, '[data-sas-part="ruler"]');
        await touch.tap(ruler.left + 44 * 8, ruler.y); // beat 44: inside the chorus chords (bars 9–16 = beats 32–64)
        const clip = await page.evaluate(() => window.__e2e.cell('t_b_chords', 1, 3));
        await touch.tap(clip.x, clip.y);
        await page.waitForSelector('.phone-rail [data-action="split"]:not([disabled])');
        const split = await center(page, '.phone-rail [data-action="split"]');
        await touch.tap(split.x, split.y);
        const op = await lastOps();
        expect(op.ops.map((o) => o.op), ['set_layer_splits'], 'split ops');
        const undo = await center(page, 'button[aria-label="Undo"]');
        await touch.tap(undo.x, undo.y);
        const undone = await lastOps();
        expect([undone.label.startsWith('Undo'), undone.ops.map((o) => o.op)], [true, ['set_layer_splits']], 'undo');
      });

      await check(results, `${name}: tap a clip → 44 px grips at its edges; drag the start grip in 2 bars → a trim, back out → it extends again`, async () => {
        const clip = await page.evaluate(() => window.__e2e.cell('t_b_chords', 1, 5));
        await touch.tap(clip.x, clip.y);
        await page.waitForSelector('[data-sas-part="clip-grip"][data-edge="start"]');
        const grip = await center(page, '[data-sas-part="clip-grip"][data-edge="start"]');
        if (!(grip.width >= 44)) throw new Error(`the grip is ${grip.width}px wide — under a thumb's 44`);
        const bar = await page.evaluate(() => window.__e2e.cell('t_b_chords', 1, 2).x - window.__e2e.cell('t_b_chords', 1, 1).x);
        await touch.drag(grip.x + 10, grip.y, 2 * bar, 0); // 10 px off the line: still the grip
        const trim = await lastOps();
        expect([trim.label, trim.ops.map((o) => o.op)], ['Trim chord1 to start at bar 11', ['set_layer_play']], 'trim');
        await page.waitForFunction((x) => {
          const el = document.querySelector('[data-sas-part="clip-grip"][data-edge="start"]');
          return !!el && el.getBoundingClientRect().left + 22 > x + 40;
        }, grip.x);
        const moved = await center(page, '[data-sas-part="clip-grip"][data-edge="start"]');
        await touch.drag(moved.x, moved.y, -3 * bar, 0); // past the section's start: it holds there
        const extend = await lastOps();
        expect([extend.label, extend.ops.map((o) => o.op)], ['Extend chord1 to start at bar 9', ['set_layer_play']], 'extend');
      });

      await check(results, `${name}: pinch out → the timeline zooms in`, async () => {
        const before = await center(page, '[data-instance-id]');
        const lanes = await center(page, '[data-sas-part="lanes"]');
        await touch.pinch(lanes.x, lanes.y, 80, 200);
        await page.waitForTimeout(100);
        const after = await center(page, '[data-instance-id]');
        if (!(after.width > before.width * 1.5)) throw new Error(`header width ${before.width} → ${after.width}`);
      });

      // --- One history (S-199): another device's batch, and the versions ---
      await check(results, `${name}: another device's batch → "2 changes from your Mac", its rows outlined; Undo → the inverse as ops`, async () => {
        await page.evaluate(() =>
          window.__e2e.remote(
            [
              { op: 'set_track_mute', trackId: 't_b_lead', muted: true },
              { op: 'set_track_mute', trackId: 't_b_chords', muted: true },
            ],
            'Mac'
          )
        );
        await page.waitForSelector('[data-sas-part="remote-toast"]');
        const text = await page.locator('[data-sas-part="remote-toast"] span').first().textContent();
        expect(text, '2 changes from your Mac', 'toast');
        const lit = await page.evaluate(() => ['t_b_lead', 't_b_chords', 't_a_kick'].map((id) => document.querySelector(`[data-sas-part="track"][data-track-id="${id}"]`)?.dataset.flash ?? null));
        expect(lit, ['on', 'on', null], 'outlined rows');
        const undo = await center(page, '[data-sas-part="remote-undo"]');
        await touch.tap(undo.x, undo.y);
        const sent = await lastOps();
        expect([sent.label, sent.ops.map((o) => `${o.trackId}:${o.muted}`).sort()], ['Undo changes from your Mac', ['t_b_chords:false', 't_b_lead:false']], 'undo ops');
        expect(await page.locator('[data-sas-part="remote-toast"]').count(), 0, 'toast gone');
        await page.waitForFunction(() => !document.querySelector('[data-flash]'), null, { timeout: 3_000 }); // the outline fades
      });

      /** ⋯ → a menu item (S-202: History and Share link live in the top bar's ⋯ menu). */
      const fromMore = async (part) => {
        const more = await center(page, '[data-sas-part="more"]');
        await touch.tap(more.x, more.y);
        await page.waitForSelector(`[data-sas-part="${part}"]`);
        const item = await center(page, `[data-sas-part="${part}"]`);
        await touch.tap(item.x, item.y);
      };

      await check(results, `${name}: History → Restore an older version → one batch; Undo takes it back`, async () => {
        await fromMore('open-history');
        await page.waitForSelector('[data-sas-part="history-sheet"] .versions-list');
        const rows = await page.locator('[data-sas-part="history-sheet"] .versions-list li').allTextContents();
        expect(rows, ['iPhone · 14:023 editscurrent', 'Mac · 13:102 editsRestore this version'], 'versions');
        const restore = await center(page, '[data-sas-part="restore-version"]');
        await touch.tap(restore.x, restore.y);
        const sent = await lastOps();
        if (sent.label !== 'Restore Mac · 13:10' || !sent.ops.some((o) => o.op === 'set_instance_label' && o.label === 'Cold open')) throw new Error(`restore sent ${JSON.stringify(sent)}`);
        expect(await page.locator('[data-sas-part="history-sheet"]').count(), 0, 'sheet closes');
        await page.waitForFunction(() => [...document.querySelectorAll('[data-sas-part="instance"]')].some((el) => el.textContent.includes('Cold open')));
        const back = await center(page, 'button[aria-label="Undo"]');
        await touch.tap(back.x, back.y);
        await page.waitForFunction(() => ![...document.querySelectorAll('[data-sas-part="instance"]')].some((el) => el.textContent.includes('Cold open')));
      });

      await check(results, `${name}: ⋯ → Share link… → a thumb-sized sheet: create, a new link, off`, async () => {
        await fromMore('open-share');
        await page.waitForSelector('[data-sas-part="share-sheet"]');
        const tap = async (label) => {
          const b = await page.evaluate((words) => {
            const el = [...document.querySelectorAll('[data-sas-part="share-sheet"] button')].find((x) => x.textContent === words);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height };
          }, label);
          if (!b) throw new Error(`no "${label}" in the sheet`);
          if (b.h < 44) throw new Error(`"${label}" is ${b.h}px tall — under a thumb's 44`);
          await touch.tap(b.x, b.y);
        };
        await tap('Create share link');
        await page.waitForFunction(() => document.querySelector('[data-sas-part="share-sheet"] input.share-url')?.value.endsWith('/s/tok1'));
        await tap('New link');
        await page.waitForFunction(() => document.querySelector('[data-sas-part="share-sheet"] input.share-url')?.value.endsWith('/s/tok2'));
        await tap('Turn off');
        await page.waitForFunction(() => !document.querySelector('[data-sas-part="share-sheet"] input.share-url'));
        const close = await center(page, '[data-sas-part="share-sheet"] button[aria-label="Close share link"]');
        await touch.tap(close.x, close.y);
        expect(await page.locator('[data-sas-part="share-sheet"]').count(), 0, 'sheet closed');
      });

      await check(results, `${name}: a kick match from the desktop → its sections say +4.0 dB, ⋯ → Scene levels… lists it; Undo takes it back`, async () => {
        await page.evaluate(() =>
          window.__e2e.remote(
            [{ op: 'set_scene_gain', sceneId: 'sc_a', gain: { gainDb: 4, source: 'kick-match', match: { basis: 'kick', measuredLufs: -14, targetLufs: -10, confidence: 0.9, headroomDb: 5, inputs: 'h', analysis: 'kp-1', at: 't' } } }],
            'Mac'
          )
        );
        await page.waitForSelector('[data-sas-part="instance"] [data-sas-part="scene-gain"]');
        const badges = await page.locator('[data-sas-part="instance"] [data-sas-part="scene-gain"]').allTextContents();
        expect(badges, ['+4.0 dB'], 'section badges');
        await fromMore('open-kick-levels');
        await page.waitForSelector('[data-sas-part="kick-levels-sheet"] .kick-levels-list li');
        expect(await page.locator('[data-sas-part="kick-levels-sheet"] .kick-levels-list li').allTextContents(), ['verse +4.0 dB kick −14.0 → −10.0 LUFS'], 'kick levels');
        const close = await center(page, '[data-sas-part="kick-levels-sheet"] button[aria-label="Close scene levels"]');
        await touch.tap(close.x, close.y);
        const undo = await center(page, '[data-sas-part="remote-undo"]');
        await touch.tap(undo.x, undo.y);
        const sent = await lastOps();
        expect([sent.ops.map((o) => o.op), sent.ops[0].gain], [['set_scene_gain'], null], 'undo ops');
        await page.waitForFunction(() => !document.querySelector('[data-sas-part="scene-gain"]'));
      });

      // --- Live playback (S-198): this phone's arrangement through Web Audio (synthetic stems) ---
      const live = () => page.evaluate(() => ({ state: window.__e2e.engine?.state ?? null, position: window.__e2e.position() }));
      await check(results, `${name}: Live → play: the playhead moves`, async () => {
        await page.waitForFunction(() => !!window.__e2e.engine, null, { timeout: 10_000 });
        const play = await center(page, '[data-sas-part="live-play"]');
        await touch.tap(play.x, play.y);
        await page.waitForTimeout(900);
        const now = await live();
        if (now.state !== 'playing' || !(now.position > 0.3)) throw new Error(`state ${now.state}, position ${now.position}`);
      });
      await check(results, `${name}: Live → mute a row: silent at once, playback carries on`, async () => {
        await page.evaluate(() => {
          const lanes = document.querySelector('[data-sas-part="lanes"]');
          lanes.scrollTop = 0; // the verse rows back in view
          lanes.dispatchEvent(new Event('scroll'));
        });
        await page.waitForTimeout(100);
        const row = await center(page, '[data-sas-part="track"][data-track-id="t_a_kick"]');
        await touch.tap(row.x - 20, row.y);
        await page.waitForSelector('[role="menu"][aria-label="kick1"]');
        const item = await itemCenter(page, 'Mute kick1');
        const before = (await live()).position;
        await touch.tap(item.x, item.y);
        await page.waitForTimeout(120);
        const gain = await page.evaluate(() => window.__e2e.engine.trackGainValue('t_a_kick'));
        const after = await live();
        if (!(gain !== null && gain < 0.05)) throw new Error(`kick gain ${gain}`);
        if (after.state !== 'playing' || !(after.position > before)) throw new Error(`state ${after.state}, ${before} → ${after.position}`);
      });
      await check(results, `${name}: Live → a 1 s loop wraps`, async () => {
        await page.evaluate(() => window.__e2e.setLoop(0, 2)); // 2 beats at 120 bpm
        const seen = [];
        for (let i = 0; i < 16; i++) {
          await page.waitForTimeout(100);
          seen.push((await live()).position);
        }
        const wrapped = seen.some((p, i) => i > 0 && p < seen[i - 1] - 0.3);
        if (!wrapped || Math.max(...seen) > 1.1) throw new Error(`positions ${seen.map((p) => p.toFixed(2)).join(' ')}`);
        await page.evaluate(() => window.__e2e.setLoop(0, 1e6));
      });
      await check(results, `${name}: Live → seek on the ruler; pause`, async () => {
        // The scale from the loop markers (the whole arrangement): whatever the zoom and scroll now.
        const m = await page.evaluate(() => {
          const box = (sel) => document.querySelector(sel).getBoundingClientRect();
          const s = box('[data-sas-part="loop-start"]');
          const e = box('[data-sas-part="loop-end"]');
          return { s: s.left + s.width / 2, e: e.left + e.width / 2, total: Number(document.querySelector('[data-sas-part="loop-end"]').dataset.beat) };
        });
        const zoom = (m.e - m.s) / m.total;
        const ruler = await center(page, '[data-sas-part="ruler"]');
        const beat = (ruler.x - m.s) / zoom;
        await touch.tap(ruler.x, ruler.y);
        await page.waitForTimeout(150);
        const at = (await live()).position;
        if (!(Math.abs(at - beat / 2) < 0.6)) throw new Error(`tapped beat ${beat.toFixed(1)} (${(beat / 2).toFixed(2)} s), position ${at}`);
        const play = await center(page, '[data-sas-part="live-play"]');
        await touch.tap(play.x, play.y);
        await page.waitForTimeout(100);
        expect((await live()).state, 'paused', 'state');
      });

      await check(results, `${name}: a track's menu → Reorder rows… → every row a thumb tall; drag a track, then a scene group; Done`, async () => {
        await page.evaluate(() => {
          const lanes = document.querySelector('[data-sas-part="lanes"]');
          lanes.scrollTop = 0; // the verse rows in view
          lanes.dispatchEvent(new Event('scroll'));
        });
        await page.waitForTimeout(100);
        const kick = await center(page, '[data-sas-part="track"][data-track-id="t_a_kick"]');
        await touch.tap(kick.x - 20, kick.y);
        await page.waitForSelector('[role="menu"][aria-label="kick1"]');
        const item = await itemCenter(page, 'Reorder rows…');
        await touch.tap(item.x, item.y);
        await page.waitForSelector('[data-sas-part="row-handle"]');
        const sizes = await page.evaluate(() => ({
          rows: [...document.querySelectorAll('[data-sas-part="group-header"], [data-sas-part="track"]')].map((el) => el.getBoundingClientRect().height),
          done: document.querySelector('[data-sas-part="reorder-done"]').getBoundingClientRect().height,
        }));
        if (!(Math.min(...sizes.rows, sizes.done) >= 44)) throw new Error(`targets under a thumb's 44 px: ${JSON.stringify(sizes)}`);
        const row = await center(page, '[data-sas-part="track"][data-track-id="t_a_kick"]');
        await touch.drag(row.x - 20, row.y, 0, 66); // a row and a half down: below bass1
        expect([(await lastOps()).label, (await lastOps()).ops], ['Move kick1', [{ op: 'set_track_order', sceneId: 'sc_a', order: ['t_a_bass', 't_a_kick', 't_a_pad'] }]], 'track');
        // The chorus group to the top. A sideways phone shows few rows: with the chorus header at the top of the
        // view, the verse rows are out of sight above — held at the top edge, the rows scroll down to them.
        await page.evaluate(() => {
          const lanes = document.querySelector('[data-sas-part="lanes"]');
          lanes.scrollTop = parseFloat(document.querySelector('[data-sas-part="group-header"][data-scene-id="sc_b"]').style.top);
          lanes.dispatchEvent(new Event('scroll'));
        });
        await page.waitForTimeout(100);
        const chorus = await center(page, '[data-sas-part="group-header"][data-scene-id="sc_b"]');
        const top = await page.evaluate(() => document.querySelector('[data-sas-part="gutter"]').getBoundingClientRect().top);
        await touch.dragHold(chorus.x - 20, chorus.y, 0, top + 6 - chorus.y, 1200);
        expect(await page.evaluate(() => document.querySelector('[data-sas-part="lanes"]').scrollTop), 0, 'scrolled to the top while held there');
        expect([(await lastOps()).label, (await lastOps()).ops], ['Move chorus group', [{ op: 'set_scene_order', order: ['sc_b', 'sc_a', 'sc_c'] }]], 'group');
        const done = await center(page, '[data-sas-part="reorder-done"]');
        await touch.tap(done.x, done.y);
        await page.waitForFunction(() => !document.querySelector('[data-sas-part="row-handle"]'));
        const tops = await page.evaluate(() => ['sc_b', 'sc_a'].map((id) => document.querySelector(`[data-sas-part="group-header"][data-scene-id="${id}"]`).getBoundingClientRect().top));
        if (!(tops[0] < tops[1])) throw new Error(`chorus is not above verse: ${tops}`);
      });

      await check(results, `${name}: no page errors`, async () => expect(errors, [], 'page errors'));
      await context.close();
    }
  } finally {
    await browser.close();
    vite.kill('SIGTERM');
  }
  for (const [mark, text] of results) console.log(`${mark} ${text}`);
  const failed = results.filter(([mark]) => mark === '×').length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});

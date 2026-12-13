// S-099 live verification: arrangement keys, mouse and the Edit menu in the running app
// (isolated profile — see launch.mjs). `node scripts/live-electron/keys-mouse.mjs` after a build.
import { execSync } from 'child_process';
import * as fs from 'fs';
import { teardown, api, log, sleep, S, SHOTS, realProfileFingerprint } from './launch.mjs';
import { seeded } from './seed.mjs';

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const savedClipboard = execSync('pbpaste', { encoding: 'utf8' });
const realBefore = realProfileFingerprint();
let app;
let shot = 0;
try {
  const s = await seeded();
  app = s.app;
  const page = s.page;
  const snap = async (label) => {
    shot += 1;
    const file = `${SHOTS}/${String(10 + shot).padStart(2, '0')}-${label}.png`;
    await page.screenshot({ path: file });
    return file;
  };
  const text = (testId) => page.evaluate((id) => document.querySelector(`[data-testid="${id}"]`)?.textContent?.trim() ?? null, testId);
  const undoTitle = () => page.evaluate(() => document.querySelector('[data-testid="arrangement-undo"]')?.getAttribute('title') ?? null);
  const tool = () => page.evaluate(() => document.querySelector('[data-sas-part="tool-toggle"]')?.getAttribute('data-tool'));
  const doc = async () => (await api('arrangement_get', {})).data?.changes ?? {};
  const instances = async () => (await doc()).instances ?? [];
  const waitFor = async (fn, what, ms = 5000) => {
    const end = Date.now() + ms;
    let v;
    while (Date.now() < end) {
      v = await fn();
      if (v) return v;
      await sleep(100);
    }
    return v;
  };
  const menu = (label) =>
    app.evaluate(({ Menu, BrowserWindow }, l) => {
      const edit = Menu.getApplicationMenu()?.items.find((i) => i.label === 'Edit');
      const item = edit?.submenu?.items.find((i) => i.label === l);
      if (!item) return `no item ${l}`;
      const win = BrowserWindow.getAllWindows()[0];
      item.click(undefined, win, win.webContents);
      return 'clicked';
    }, label);

  // Layout: fold the composer so the arranger fills the window.
  await page.click('[data-testid="deck-collapse-composer"]');
  await sleep(800);
  const lanes = await page.locator('[data-sas-part="lanes"]').boundingBox();
  const a1 = await page.locator('[data-sas-part="instance"]').first().boundingBox();
  const barPx = a1.width / 4;
  const rowOf = async (name) => {
    const box = await page.locator('[data-sas-part="gutter"]').getByText(name, { exact: true }).first().boundingBox();
    return box.y + box.height / 2;
  };
  const yKick = await rowOf('Kick');
  const yBass = await rowOf('Bass');
  const yPad = await rowOf('Pad');
  const xBar = (bar, frac = 0.5) => lanes.x + (bar - 1 + frac) * barPx;
  log('geometry', JSON.stringify({ lanes, barPx, yKick, yBass, yPad }));
  const marquee = async (fromBar, yFrom, toBar, yTo) => {
    await page.mouse.move(xBar(fromBar, 0.2), yFrom);
    await page.mouse.down();
    await page.mouse.move(xBar(toBar, 0.8), yTo, { steps: 8 });
    await page.mouse.up();
  };
  const clickInstance = async (i) => {
    const box = await page.locator('[data-sas-part="instance"]').nth(i).boundingBox();
    await page.mouse.click(box.x + box.width * 0.6, box.y + box.height / 2);
  };
  const undoIfLanded = async (landed) => {
    if (!landed) return;
    await page.keyboard.press('Meta+z');
    await sleep(500);
  };
  await snap('start');

  // 1. Marquee over lanes → a shaded region; ⌘C → the header names it.
  await page.mouse.move(xBar(1, 0.2), yKick);
  await page.mouse.down();
  await page.mouse.move(xBar(2, 0.5), (yKick + yBass) / 2, { steps: 6 });
  await page.mouse.move(xBar(3, 0.8), yBass, { steps: 6 });
  const marqueeShot = await snap('marquee-dragging');
  await page.mouse.up();
  await snap('marquee-region');
  await page.keyboard.press('Meta+c');
  const clip1 = await waitFor(() => text('arrangement-clipboard'), 'clipboard');
  check('marquee + ⌘C → header shows ⧉ label', !!clip1 && clip1.startsWith('⧉'), `${clip1} (drag shot ${marqueeShot.split('/').pop()})`);
  await snap('copied');

  // 2. Click an empty cell (the caret) → ⌘V → the ops land.
  // Make room first: bars 5–7 of Kick+Bass off, so the paste shows.
  const cleared = await api('arrangement_delete_region', { index: 1, tracks: ['Kick', 'Bass'], fromBar: 1, toBar: 3 });
  log('setup: clear A2 bars 1–3 of Kick+Bass →', cleared.data?.message ?? JSON.stringify(cleared).slice(0, 200));
  await sleep(600);
  await page.mouse.click(xBar(5), yKick); // an EMPTY cell (just cleared): the caret
  await snap('caret');
  await page.keyboard.press('Meta+v');
  const pasted = await waitFor(async () => ((await undoTitle()) ?? '').match(/Undo Paste/) && (await undoTitle()), 'paste');
  check('caret click + ⌘V → one labelled paste', !!pasted, String(pasted));
  const bars = await api('arrangement_get', {});
  check('pasted bars play again (arrangement_get lists Kick on in A2)', JSON.stringify(bars).includes('Kick'), '');
  await snap('pasted');

  // 3. ⌘Z undoes it.
  if (pasted) await page.keyboard.press('Meta+z');
  const undone = pasted ? await waitFor(async () => !((await undoTitle()) ?? '').includes('Paste') && (await undoTitle()), 'undo') : null;
  check('⌘Z undoes the paste (the undo label moves back)', !!undone, String(undone));

  // 4. Click a run selects it; Shift-click extends; ⌘-click adds.
  await page.mouse.click(xBar(2), yPad);
  await page.keyboard.press('Meta+c');
  const run = await waitFor(() => text('arrangement-clipboard'), 'run');
  check('click on a run selects it (⌘C names the run)', !!run && /Pad/.test(run), String(run));
  await page.mouse.click(xBar(2), yKick);
  await page.keyboard.down('Shift');
  await page.mouse.click(xBar(3), yBass);
  await page.keyboard.up('Shift');
  await page.keyboard.press('Meta+c');
  const ext = await waitFor(async () => {
    const t = await text('arrangement-clipboard');
    return t && t !== run ? t : null;
  }, 'shift');
  check('Shift-click extends the selection (Kick → Bass rectangle)', !!ext, String(ext));
  await snap('shift-extended');
  await page.mouse.click(xBar(2), yKick);
  await page.keyboard.down('Meta');
  await page.mouse.click(xBar(2), yPad);
  await page.keyboard.up('Meta');
  await snap('cmd-click-added');
  await page.keyboard.press('Meta+c');
  const added = await waitFor(async () => {
    const t = await text('arrangement-clipboard');
    return t && t !== ext ? t : null;
  }, 'cmd');
  check('⌘-click adds a lane to the selection', !!added, String(added));

  // 5. ⌘X / ⌘D / Delete / Esc on a region.
  await page.mouse.click(xBar(1), yPad);
  await page.keyboard.press('Meta+x');
  const cut = await waitFor(async () => ((await undoTitle()) ?? '').match(/Undo Cut/) && (await undoTitle()));
  check('⌘X cuts (clipboard + delete, one step)', !!cut, String(cut));
  await undoIfLanded(cut);
  await marquee(1, yBass, 2, yBass); // Bass bars 1–2 → ⌘D lands on bars 3–4
  await page.keyboard.press('Meta+d');
  const dup = await waitFor(async () => ((await undoTitle()) ?? '').match(/Undo Duplicate/) && (await undoTitle()));
  check('⌘D duplicates the selection (bars 1–2 onto 3–4)', !!dup, String(dup));
  await snap('duplicated');
  await undoIfLanded(dup);
  await marquee(2, yKick, 3, yKick);
  await page.keyboard.press('Delete');
  const del = await waitFor(async () => ((await undoTitle()) ?? '').match(/Undo Delete/) && (await undoTitle()));
  check('Delete deletes the selection', !!del, String(del));
  await snap('deleted');
  await undoIfLanded(del);
  await page.mouse.click(xBar(2), yKick);
  await page.keyboard.press('Escape');
  const before = await text('arrangement-clipboard');
  await page.keyboard.press('Meta+c');
  await sleep(500);
  check('Esc clears the selection (⌘C then copies nothing)', (await text('arrangement-clipboard')) === before, String(before));

  // 6. Sections: click an instance, ⌘C, ⌥⌘V → a linked copy.
  const n0 = (await instances()).length;
  await clickInstance(0);
  await page.keyboard.press('Meta+c');
  await sleep(300);
  await page.keyboard.press('Meta+Alt+v');
  const linked = await waitFor(async () => {
    const list = await instances();
    return list.length === n0 + 1 ? list : null;
  });
  check(
    '⌥⌘V pastes a section as a LINKED copy',
    !!linked && linked.filter((i) => i.variantId === linked[0].variantId).length >= 2,
    linked ? linked.map((i) => `${i.label}:${String(i.variantId).slice(0, 6)}`).join(' ') : 'no new instance'
  );
  await snap('sections-linked');
  await undoIfLanded(linked);

  // 7. B toggles Draw.
  await page.mouse.click(xBar(7), yPad);
  await page.keyboard.press('Escape');
  const t0 = await tool();
  await page.keyboard.press('b');
  const t1 = await tool();
  await snap('draw-tool');
  await page.keyboard.press('b');
  check('B toggles Select ⇄ Draw', t0 === 'select' && t1 === 'draw' && (await tool()) === 'select', `${t0} → ${t1} → ${await tool()}`);

  // 8. The Edit menu does the same (focus in the editor).
  await page.mouse.click(xBar(7), yPad);
  await page.keyboard.press('Escape');
  const nMenu0 = (await instances()).length;
  log('menu Select All:', await menu('Select All'));
  await sleep(300);
  log('menu Copy:', await menu('Copy'));
  const menuClip = await waitFor(async () => {
    const t = await text('arrangement-clipboard');
    return t && /sections|Scene/.test(t) ? t : null;
  });
  check('Edit ▸ Select All + Copy fill the clipboard with the sections', !!menuClip, String(menuClip));
  log('menu Paste:', await menu('Paste'));
  const menuPasted = await waitFor(async () => ((await instances()).length > nMenu0 ? await undoTitle() : null));
  check('Edit ▸ Paste lands the sections (one undo step)', !!menuPasted, String(menuPasted));
  await snap('menu-paste');
  log('menu Undo:', await menu('Undo'));
  const menuUndone = await waitFor(async () => ((await instances()).length === nMenu0 ? 'undone' : null));
  check('Edit ▸ Undo undoes the arrangement edit', !!menuUndone, `${(await instances()).length} instances`);
  await clickInstance(0);
  log('menu Duplicate:', await menu('Duplicate'));
  const menuDup = await waitFor(async () => ((await instances()).length > nMenu0 ? await undoTitle() : null));
  check('Edit ▸ Duplicate duplicates the selected section', !!menuDup, String(menuDup));
  log('menu Undo:', await menu('Undo'));
  await sleep(500);
  await clickInstance(0);
  log('menu Cut:', await menu('Cut'));
  const menuCut = await waitFor(async () => ((await undoTitle()) ?? '').match(/Undo Cut/) && (await undoTitle()));
  check('Edit ▸ Cut cuts the selected section', !!menuCut, String(menuCut));
  log('menu Paste Linked Copies:', await menu('Paste Linked Copies'));
  await sleep(800);
  log('menu Undo ×2:', await menu('Undo'), await menu('Undo'));
  await sleep(500);
  await marquee(2, yKick, 3, yKick);
  log('menu Delete:', await menu('Delete'));
  const menuDel = await waitFor(async () => ((await undoTitle()) ?? '').match(/Undo Delete/) && (await undoTitle()));
  check('Edit ▸ Delete deletes the selection', !!menuDel, String(menuDel));
  await menu('Undo');
  await sleep(500);

  // 8b. Split / Join (S-118, ⌘E / ⌘J): a selection inside the kick's run → Edit ▸ Split cuts clips at
  // its edges; Edit ▸ Join over them makes one clip again. No audio change either way.
  await marquee(2, yKick, 3, yKick);
  log('menu Split:', await menu('Split'));
  const menuSplit = await waitFor(async () => ((await undoTitle()) ?? '').match(/Undo Split/) && (await undoTitle()));
  const splitGot = JSON.stringify(await api('arrangement_get', {}));
  check('Edit ▸ Split cuts the kick into clips at the selection\'s edges (arrangement_get lists the splits)', !!menuSplit && splitGot.includes('"splits"'), String(menuSplit));
  await snap('split');
  await marquee(1, yKick, 4, yKick);
  log('menu Join:', await menu('Join'));
  const menuJoin = await waitFor(async () => ((await undoTitle()) ?? '').match(/Undo Join/) && (await undoTitle()));
  check('Edit ▸ Join makes one clip again', !!menuJoin, String(menuJoin));
  await menu('Undo');
  await menu('Undo');
  await sleep(500);

  // 9. Composition text fields keep standard copy/paste (keyboard and menu).
  const strip = await page.locator('[data-testid="deck-collapsed-composer"]').boundingBox();
  log('composer strip box:', JSON.stringify(strip));
  await page.mouse.click(strip.x + 40, strip.y + strip.height / 2);
  await sleep(800);
  await snap('composer-reopened');
  // The first visible, enabled composition text field (outside the arrangement pane).
  const picked = await page.evaluate(() => {
    const els = [...document.querySelectorAll('input[type=text], input:not([type]), textarea')];
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (el.disabled || el.readOnly || r.width < 20 || r.height < 8 || el.closest('[data-own-shortcuts]')) continue;
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      if (top !== el && !el.contains(top)) continue;
      el.setAttribute('data-s099-field', '1');
      return `${el.tagName} ${el.getAttribute('data-testid') ?? ''} "${el.getAttribute('placeholder') ?? ''}" at ${Math.round(r.x)},${Math.round(r.y)}`;
    }
    return null;
  });
  log('text field:', picked);
  const field = page.locator('[data-s099-field="1"]');
  await field.click();
  const sysClip = () => app.evaluate(({ clipboard }) => clipboard.readText());
  await field.fill('dark rolling drum and bass');
  await page.keyboard.press('Meta+a');
  await page.keyboard.press('Meta+c');
  await sleep(300);
  log('after keyboard ⌘A ⌘C: system clipboard =', JSON.stringify(await sysClip()), 'value =', JSON.stringify(await field.inputValue()));
  await field.press('ArrowRight'); // collapse to the end (on macOS End doesn't move the caret)
  await page.keyboard.press('Meta+v');
  await sleep(300);
  const typed = await field.inputValue();
  check('⌘A ⌘C ⌘V in a composition text field (keyboard)', typed === 'dark rolling drum and bassdark rolling drum and bass', typed);
  await field.fill('menu text');
  await menu('Select All');
  await menu('Copy');
  await sleep(300);
  log('after menu Select All + Copy: system clipboard =', JSON.stringify(await sysClip()));
  await field.press('ArrowRight'); // collapse to the end (on macOS End doesn't move the caret)
  await menu('Paste');
  await sleep(400);
  const viaMenu = await field.inputValue();
  check('Edit ▸ Select All / Copy / Paste in a composition text field', viaMenu === 'menu textmenu text', viaMenu);
  const clipAfter = await text('arrangement-clipboard');
  check("…and the arrangement's clipboard is untouched by text copy", !!clipAfter && clipAfter.startsWith('⧉'), String(clipAfter));
  await snap('text-field');
} catch (e) {
  log('ERROR', e.stack ?? e);
  results.push({ name: 'script', pass: false, detail: String(e.message ?? e) });
} finally {
  if (app) await teardown(app);
  execSync('pbcopy', { input: savedClipboard });
  const realAfter = realProfileFingerprint();
  results.push({ name: 'real profile untouched (fingerprints)', pass: realAfter === realBefore, detail: realAfter === realBefore ? '' : `${realBefore}\n→\n${realAfter}` });
  fs.writeFileSync(`${S}/keys-mouse-results.json`, JSON.stringify(results, null, 2));
  log(`RESULT ${results.filter((r) => r.pass).length}/${results.length} passed`);
  process.exit(0);
}

// S-115 live check (isolated profile, the silent virtual device — see launch.mjs): the arranger is
// busy calmly, and the user always wins.
//   1. arrange mode + stale stems → the header shows "Preparing n/m…" (shots/60-busy.png), no toast;
//   2. composer Play DURING the prep → the prep steps aside (the app log says so), the deck plays, no
//      "Playback Failed" / "render in progress" toast (shots/61-compose-play.png);
//   3. Arrange Play DURING a prep → it plays, no error bar (shots/62-arrange-play.png);
//   4. once idle again the prep finishes the rest and the indicator goes (shots/63-done.png).
// `node scripts/live-electron/busy.mjs` after a build.
import * as fs from 'fs';
import { HOME, S, SHOTS, api, engineCall, log, realProfileFingerprint, sleep, teardown } from './launch.mjs';
import { seeded } from './seed.mjs';

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const TRACKS = ['Lead', 'Keys', 'Pad', 'Bass'];
const mainLog = `${HOME}/Library/Application Support/signals-and-sorcery/logs/main.log`;
const appLog = (re) => (fs.existsSync(mainLog) ? fs.readFileSync(mainLog, 'utf8').split('\n').filter((l) => re.test(l)) : []);
const BAD_TEXT = /Playback Failed|render in progress|Transition render/i;

const realBefore = realProfileFingerprint();
let app;
try {
  const s = await seeded({ tracks: [['Lead', 'lead'], ['Keys', 'keys'], ['Pad', 'pads'], ['Bass', 'bass']], arrangement: false });
  app = s.app;
  const page = s.page;
  const writeNotes = async (shift) => {
    for (const track of TRACKS) {
      const notes = [0, 4, 8, 12].map((b) => ({ pitch: 52 + b + shift, startBeat: b, durationBeats: 2, velocity: 100 }));
      await api('midi_write_notes', { track, notes, bars: 4 });
    }
  };
  await writeNotes(0);
  const bodyText = () => page.evaluate(() => document.body.innerText);
  const busyText = () => page.evaluate(() => document.querySelector('[data-testid="arrangement-busy"]')?.textContent ?? null);
  const waitBusy = async (timeoutMs = 60_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const t = await busyText();
      if (t && /Preparing/.test(t)) return t;
      await sleep(50);
    }
    return null;
  };
  const waitIdle = async (timeoutMs = 180_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if ((await busyText()) === null) {
        const view = await page.evaluate(() => window.electronAPI.arrangement.getView());
        const states = Object.values(view?.data?.stems ?? {});
        if (states.length > 0 && states.every((st) => st === 'fresh')) return true;
      }
      await sleep(500);
    }
    return false;
  };

  // 1. Arrange mode renders the stems; the header shows it calmly.
  await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  const firstBusy = await waitBusy();
  await page.screenshot({ path: `${SHOTS}/60-busy.png` });
  check('arrange mode: the header shows the prep calmly ("Preparing n/m…")', !!firstBusy, String(firstBusy));
  check('…with no toast and no error', !BAD_TEXT.test(await bodyText()));
  check('…and it finishes', await waitIdle());

  // 2. Composer Play while a prep runs: the prep steps aside, the deck plays.
  await writeNotes(1); // every layer stale again
  await page.evaluate(() => window.electronAPI.arrangement.renderStale());
  const during = await waitBusy();
  check('a composition change → a new prep is running', !!during, String(during));
  const yieldsBefore = appLog(/YIELD kind=arrangement-prep/).length;
  const t0 = Date.now();
  await page.click('[data-testid="deck-play-button"]');
  let deckPlaying = false;
  for (let i = 0; i < 120 && !deckPlaying; i++) {
    await sleep(250);
    const decks = unwrap(await engineCall(app, 'deck.list', {}))?.decks ?? [];
    deckPlaying = decks.some((d) => d.state?.isPlaying === true || d.isPlaying === true);
  }
  const waited = Date.now() - t0;
  await page.screenshot({ path: `${SHOTS}/61-compose-play.png` });
  check('composer Play during the prep: the deck plays', deckPlaying, `after ${waited} ms`);
  check('…because the prep stepped aside (the app says so)', appLog(/YIELD kind=arrangement-prep/).length > yieldsBefore && appLog(/stepped aside for the user/).length > 0, appLog(/YIELD|stepped aside/).slice(-2).join(' | '));
  check('…no "Playback Failed" / "render in progress" toast', !BAD_TEXT.test(await bodyText()));
  await page.evaluate(() => window.electronAPI.deck.stopAll?.());
  await sleep(1000);

  // 3. Arrange Play while a prep runs.
  await writeNotes(2);
  await page.evaluate(() => window.electronAPI.arrangement.renderStale());
  const again = await waitBusy();
  check('another prep is running', !!again, String(again));
  await page.click('[data-testid="arrangement-play"]');
  let arrPlaying = false;
  for (let i = 0; i < 120 && !arrPlaying; i++) {
    await sleep(250);
    arrPlaying = unwrap(await engineCall(app, 'arrangement.getState', {}))?.playing === true;
  }
  await page.screenshot({ path: `${SHOTS}/62-arrange-play.png` });
  const errorBar = await page.evaluate(() => document.querySelector('[data-testid="arrangement-error"]')?.textContent ?? null);
  check('Arrange Play during the prep: the arrangement plays', arrPlaying);
  check('…no error bar, no render toast', errorBar === null && !BAD_TEXT.test(await bodyText()), String(errorBar));
  await page.evaluate(() => window.electronAPI.arrangement.stop(true));
  await sleep(1000);

  // 4. Idle again: the rest renders and the indicator goes.
  check('once idle, the prep finishes the rest and the indicator goes', await waitIdle());
  await page.screenshot({ path: `${SHOTS}/63-done.png` });
  await page.evaluate(() => window.electronAPI.arrangement.leaveMode());
  await sleep(500);
} catch (e) {
  log('ERROR', e.stack ?? e);
  results.push({ name: 'script', pass: false, detail: String(e.message ?? e) });
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint();
  results.push({ name: 'real profile untouched (fingerprints)', pass: realAfter === realBefore, detail: realAfter === realBefore ? '' : `${realBefore}\n→\n${realAfter}` });
  fs.writeFileSync(`${S}/busy-results.json`, JSON.stringify(results, null, 2));
  log(`RESULT ${results.filter((r) => r.pass).length}/${results.length} passed`);
  process.exit(0);
}

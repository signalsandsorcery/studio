// A fixture in the scratch app, no LLM: a bound project (one scene), a few tracks and a two-instance arrangement.
import { S, api, freshProfile, launch, log, sleep, waitEngineReady, waitJob } from './launch.mjs';

const ok = (r, what) => {
  const inner = r?.data ?? r;
  if (!r?.success || inner?.success === false) throw new Error(`${what} failed: ${JSON.stringify(r).slice(0, 400)}`);
  return inner;
};

/**
 * Fresh scratch profile → the app → `bindWithPath` (a real engine project in the scratch home) →
 * tracks via `dsl_track_create` (no sceneId: the active scene; an explicit one works since S-107)
 * → the project's arrangement (seeded by the first Arrange, S-105) + a
 * second instance. Reloads the page so the
 * renderer's binding context (a 30 s poll) sees the project.
 */
export async function seeded(opts = {}) {
  const tracks = opts.tracks ?? [
    ['Kick', 'kicks'],
    ['Bass', 'bass'],
    ['Pad', 'pads'],
  ];
  freshProfile();
  const app = await launch();
  let page = await app.firstWindow({ timeout: 90_000 });
  // A page that crashes or closes says so (a long first plugin scan has outlived the window before).
  page.on('crash', () => log('PAGE CRASHED (renderer process gone)'));
  page.on('close', () => log('PAGE CLOSED'));
  app.on('window', (w) => log('new window:', w.url()));
  await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(() => !!window.electronAPI?.binding, null, { timeout: 60_000 });
  await waitEngineReady(); // a fresh profile's startup plugin scan can hold the engine's message thread
  if (page.isClosed()) {
    const open = app.windows().filter((w) => !w.isClosed());
    log(`the first window closed during the engine wait; ${open.length} window(s) open`);
    if (open.length === 0) throw new Error('no app window left after the engine wait');
    page = open[0];
    await page.waitForFunction(() => !!window.electronAPI?.binding, null, { timeout: 60_000 });
  }
  const bound = await page.evaluate((p) => window.electronAPI.binding.bindWithPath(p, 'Live fixture'), `${S}/home/fixture.sasproj`);
  if (!bound?.success) throw new Error(`bind failed: ${JSON.stringify(bound).slice(0, 300)}`);
  log('bound', bound.boundProject?.projectId);
  await sleep(1500);

  // The bound project's first scene can land a moment after the bind under load: poll for it.
  let scenes = null;
  let scene = null;
  for (let i = 0; i < 120 && !scene; i++) { // up to 60 s
    if (i > 0) await sleep(500);
    scenes = ok(await api('scene_get_all', {}), 'scene_get_all');
    scene = (scenes.changes?.scenes ?? scenes.scenes ?? scenes.data?.scenes ?? [])[0] ?? null;
  }
  if (!scene) throw new Error(`no scene: ${JSON.stringify(scenes).slice(0, 300)}`);
  for (const [name, role] of tracks) {
    ok(await waitJob(await api('dsl_track_create', { name, role })), `dsl_track_create ${name}`);
    log('track', name);
  }
  await sleep(1000);
  if (opts.arrangement !== false) {
    // S-105: one arrangement per project — the first Arrange seeds it (then back to composing).
    const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
    if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
    await page.evaluate(() => window.electronAPI.arrangement.leaveMode());
    ok(await api('arrangement_insert_instance', { scene: scene.name }), 'arrangement_insert_instance');
  }
  await page.reload();
  await page.waitForSelector('[data-sas-part="arranger"], [data-testid="arrangement-empty"], [data-testid="arrangement-start"]', { timeout: 60_000 });
  await sleep(1500);
  return { app, page, scene };
}

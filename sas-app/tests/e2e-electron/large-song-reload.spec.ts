import { expect, test } from './fixtures/electron-fixture';
import { project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, PARTS, tool } from './tones';

/** An agent at work makes the page read the song again about once a second. In a large song that must not be felt. */
test.describe('The page reads a large song again, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);
  test('50 scenes of 10 tracks hold the page up for well under a tenth of a second', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const measure = async (label: string): Promise<number> => {
      const { tracks, scenes } = await project(page);
      const trackId = tracks[0].id;
      const got = await page.evaluate(async id => {
        const api = (window as unknown as { electronAPI: { tools: { execute(name: string, params: unknown): Promise<unknown> }; projectBinding: { getCurrentProject(): Promise<unknown> } } }).electronAPI;
        // One for all turns: a new one each time is garbage by the hundred thousand, and collecting it holds the page up for seconds.
        const turn = new MessageChannel();
        const out: Array<{ blocked: number; longest: number; tasks: number; answer: number }> = [];
        for (let i = 0; i < 9; i++) {
          let last = performance.now(), blocked = 0, longest = 0; const tasks: number[] = [];
          const seen = new PerformanceObserver(list => { for (const e of list.getEntries()) tasks.push(e.duration); });
          seen.observe({ entryTypes: ['longtask'] });
          const asked = performance.now(); let answer = 0;
          const told = api.tools.execute('dsl_track_pan', { trackId: id, pan: i / 20, nonce: Math.random() }).then(() => { answer = performance.now() - asked; });
          for (const end = performance.now() + 1500; performance.now() < end;) {
            await new Promise(next => { turn.port1.onmessage = next; turn.port2.postMessage(0); });
            const now = performance.now(), gap = now - last; last = now;
            if (gap > 8) { blocked += gap; longest = Math.max(longest, gap); }
          }
          await told;
          seen.disconnect();
          out.push({ blocked: Math.round(blocked), longest: Math.round(longest), tasks: Math.round(tasks.reduce((a, b) => a + b, 0)), answer: Math.round(answer) });
        }
        const read: number[] = [];
        for (let i = 0; i < 9; i++) { const a = performance.now(); await api.projectBinding.getCurrentProject(); read.push(performance.now() - a); }
        const mid = (v: number[]): number => Math.round(v.sort((a, b) => a - b)[4] * 10) / 10;
        return { blocked: mid(out.map(o => o.blocked)), longest: mid(out.map(o => o.longest)), longtasks: mid(out.map(o => o.tasks)), read: mid(read), all: out.map(o => o.longest).join(), answers: out.map(o => o.answer).join() };
      }, trackId);
      console.log(`MEASURED ${label}: ${scenes.length} scenes, ${tracks.length} tracks: ${JSON.stringify(got)}`);
      return got.longest;
    };
    await measure('small');
    for (let i = 1; i < 10; i++) await tool(page, 'dsl_track_create', { name: `T${i}`, sceneId, nonce: i });
    await measure('ten tracks');
    let longest = 0; // a song holds 512 tracks at most
    for (const size of [15, 50]) {
      const started = Date.now();
      while ((await project(page)).scenes.length < size) await tool(page, 'scene_duplicate', { sceneId, nonce: Math.random() });
      console.log(`MEASURED made ${size} in ${Date.now() - started} ms`);
      await page.waitForTimeout(2_000);
      longest = await measure(`${size}`);
    }
    expect((await project(page)).scenes).toHaveLength(50);
    expect(longest, 'ms the page answered nothing').toBeLessThan(100);
  });
});

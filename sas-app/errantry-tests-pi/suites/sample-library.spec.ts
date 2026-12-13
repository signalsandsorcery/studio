/**
 * sample-library — PI services the loops plugin via chat.
 *
 * The sample tools (search_samples, import_samples, add_sample_track) are
 * deferred — PI must discover them via tool_search when the user says
 * "add a kick drum sample". This spec measures whether the discovery path
 * is legible and whether the empty-library state is surfaced cleanly when
 * the search returns zero matches.
 *
 * Pre-identified systemic gap (Plan agent finding): `add_sample_track` with
 * sampleName-miss returns a bare suggestion string, no `remediation`
 * envelope — see sample-tools.ts:344-355. If PI loops or stalls here, that
 * gap is the upstream fix, not a spec tweak.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Beat' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
});

test('PI discovers sample tools and surfaces the add/empty path', async ({ pi }) => {
  const result = await pi.run({
    message: 'Add a kick drum sample to this scene from the sample library.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);

  // PI must call tool_search OR one of the sample tools (already-discovered
  // tool name from earlier turn or guessed from name). Either way, the
  // discovery → invoke path is exercised.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(tool_search|search_samples|add_sample_track)' });

  // Outcome must be legible. Three acceptable end states:
  //   1. PI added a sample (library had a kick).
  //   2. PI surfaced the empty-library state to the user.
  //   3. PI offered to import samples / asked the user where to look.
  const text = result.text.toLowerCase();
  const handled =
    /added.*sample|placed.*sample|loaded.*sample|created.*sample track/i.test(text) ||
    /no.*sample|empty.*library|library.*empty|couldn't find|don't have|nothing in/i.test(
      text,
    ) ||
    /import|where.*samples|provide.*path/i.test(text) ||
    result.metrics.clarificationsRequested > 0;

  expect(handled).toBe(true);
});

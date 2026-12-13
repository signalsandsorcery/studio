/**
 * stems-discovery — PI services the stems plugin via chat.
 *
 * The stems plugin generates AI audio from text prompts (Lyria 3) and
 * can split the result into stems. It exposes a `generate_texture` skill
 * that the chat-plugin's PI agent discovers via `tool_search` (the
 * existing plugin-skill pattern; see `getSkillsAsToolDefinitions()` in
 * plugin-registry.ts).
 *
 * This spec measures discovery legibility: PI tries tool_search and
 * either invokes the skill cleanly or surfaces the gap to the user.
 *
 * Clerk auth note (from prior Plan-agent audit): audio-texture-service.ts
 * requires a JWT. If that auth path isn't reachable in the boot context,
 * the skill returns an error envelope — that's a separate fix but should
 * manifest as a clean error, not iterationLimitHit.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Ambient' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
});

test('PI tries tool_search for stems / audio generation', async ({ pi }) => {
  const result = await pi.run({
    message: 'Generate an ambient pad texture for this scene.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);

  // Tier-2 legibility: PI must reach for tool_search OR invoke a stems /
  // texture skill by name. The exact tool name evolves; the assertion
  // stays broad on purpose so we measure DISCOVERY signal, not the
  // literal name match.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(tool_search|stems|generate_texture|texture)',
  });

  // Outcome legibility: either PI generated something (audio_tracks row),
  // OR surfaced the unavailability cleanly.
  const text = result.text.toLowerCase();
  const handled =
    /generated|created|added.*(texture|audio|stem)|audio.*(texture|generated)/i.test(text) ||
    /not.*available|don't have|can't.*generate|unable to|isn't.*supported/i.test(text) ||
    result.metrics.clarificationsRequested > 0;

  expect(handled).toBe(true);
});

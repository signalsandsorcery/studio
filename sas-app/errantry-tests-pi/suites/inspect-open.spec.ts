/**
 * inspect-open — open-ended state questions the agent must compose answers
 * for.
 *
 * Distinct from inspect.spec.ts, which poses prescriptive single-tool
 * questions ("which scene is active"). These specs pose questions the
 * agent has to *reason* its way through — counting across scenes, joining
 * across tables, asking the engine for health, listing DB schema. The
 * legibility contract for "make the agent answer ANY state question" lives
 * here.
 *
 * Each spec seeds a known state via /api/v1/execute (LLM-less), then
 * measures whether the chat-plugin produces a correct natural-language
 * answer with reasonable friction. Multiple tool paths are accepted where
 * a curated tool exists (e.g. scene_get_tracks alongside db_query);
 * specs that require composition lock down the read primitive
 * (db_query, db_describe_schema, system_get_health) explicitly.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('answers "how many tracks are in scene Verse?"', async ({ pi, seed }) => {
  const verse = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  await seed.executeTool('scene_activate', { sceneId: verse.sceneId });
  for (let i = 0; i < 3; i++) {
    await seed.executeTool('dsl_track_create', { name: `Verse Track ${i}`, role: 'bass' });
  }
  const chorus = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Chorus' });
  await seed.executeTool('scene_activate', { sceneId: chorus.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'Chorus Track', role: 'lead' });
  // Re-activate Verse so the agent doesn't accidentally answer for Chorus.
  await seed.executeTool('scene_activate', { sceneId: verse.sceneId });

  const result = await pi.run({
    message: 'How many tracks are in the Verse scene? Report just the number.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // Either path is fine: composed db_query, or curated scene_get_tracks /
  // sas_inspect_scene. The win condition is the right ANSWER.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db_query|scene_get_tracks|sas_inspect|dsl_list_tracks)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/\b3\b|three/i);
});

test('answers "how many bass tracks do I have?"', async ({ pi, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'b1', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'b2', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'l1', role: 'lead' });

  const result = await pi.run({
    message: 'How many bass tracks do I have in this project? Report just the count.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db_query|dsl_list_tracks|sas_inspect)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/\b2\b|two/i);
});

test('answers "which scene has the most tracks?"', async ({ pi, seed }) => {
  const verse = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  const chorus = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Chorus' });
  const bridge = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Bridge' });

  // Verse: 2 tracks, Chorus: 5 tracks, Bridge: 1 track. Chorus wins.
  await seed.executeTool('scene_activate', { sceneId: verse.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'v1', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'v2', role: 'lead' });
  await seed.executeTool('scene_activate', { sceneId: chorus.sceneId });
  for (let i = 0; i < 5; i++) {
    await seed.executeTool('dsl_track_create', { name: `c${i}`, role: 'pads' });
  }
  await seed.executeTool('scene_activate', { sceneId: bridge.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'br1', role: 'drums' });

  const result = await pi.run({
    message: 'Which scene has the most tracks in this project? Name the scene.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // This composition has no curated tool — the agent must either run db_query
  // with GROUP BY, or walk every scene with scene_get_tracks / sas_inspect_*.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db_query|scene_get_tracks|sas_inspect|dsl_list_tracks)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/Chorus/i);
});

test('answers "what tables are in the database?"', async ({ pi }) => {
  // No seed needed — we're asking about the schema, which is constant.
  const result = await pi.run({
    message: 'What tables are in the app\'s database? List the table names.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // This question has only ONE legitimate path — db_describe_schema. The
  // agent must reach for the schema primitive, not guess from memory.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ tool: 'db_describe_schema' });
  // The schema includes these core tables — the agent's reply should
  // mention at least one of them.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/tracks|projects|loop_sections/i);
});

test('answers "is the system performing well?"', async ({ pi }) => {
  const result = await pi.run({
    message: 'Is the system performing well right now? Give me a quick health check.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // Only system_get_health can answer this — no curated tool reports
  // verdict / xrun / latency.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ tool: 'system_get_health' });
  // The reply should quote one of the three verdicts.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/healthy|degraded|unreachable/i);
});

test('answers "are any tracks muted? which ones?"', async ({ pi, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'Alive', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'Doomed', role: 'lead' });
  await seed.executeTool('dsl_track_mute', { trackId: 'Doomed', mute: true });

  const result = await pi.run({
    message: 'Are any tracks currently muted? If yes, name them.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db_query|dsl_list_tracks|scene_get_tracks|sas_inspect)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/Doomed/i);
});

test('answers "how many tracks total do I have in this project?"', async ({ pi, seed }) => {
  const a = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'A' });
  const b = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'B' });
  await seed.executeTool('scene_activate', { sceneId: a.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'a1', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'a2', role: 'lead' });
  await seed.executeTool('scene_activate', { sceneId: b.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'b1', role: 'drums' });
  await seed.executeTool('dsl_track_create', { name: 'b2', role: 'pads' });

  const result = await pi.run({
    message: 'How many tracks total do I have in this project, across all scenes?',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db_query|dsl_list_tracks|sas_inspect)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/\b4\b|four/i);
});

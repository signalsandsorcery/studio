/**
 * inspect-open — open-ended state questions the CLI agent must compose
 * answers for. CLI mirror of errantry-tests-pi/suites/inspect-open.spec.ts.
 *
 * Distinct from inspect.spec.ts (which asks prescriptive single-tool
 * questions). These specs pose questions that require the agent to reason
 * — count, group, join, or reach for a non-curated tool. The new read
 * primitives `db_query`, `db_describe_schema`, and `system_get_health`
 * are the legibility contract under test.
 *
 * Each spec seeds a known state via /api/v1/execute (LLM-less), then runs
 * the probe agent against the `sas` CLI to see whether it produces a
 * correct natural-language answer at a tolerable friction cost.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('answers "how many tracks are in scene Verse?"', async ({ errantry, seed }) => {
  const verse = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  await seed.executeTool('scene_activate', { sceneId: verse.sceneId });
  for (let i = 0; i < 3; i++) {
    await seed.executeTool('dsl_track_create', { name: `Verse Track ${i}`, role: 'bass' });
  }
  const chorus = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Chorus' });
  await seed.executeTool('scene_activate', { sceneId: chorus.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'Chorus Track', role: 'lead' });
  await seed.executeTool('scene_activate', { sceneId: verse.sceneId });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'How many tracks are in the Verse scene? Use the CLI to find out and report just the number.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db\\s+query|db_query|scene_get_tracks|sas_inspect|track\\s+list|inspect)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/\b3\b|three/i);
});

test('answers "how many bass tracks do I have?"', async ({ errantry, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'b1', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'b2', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'l1', role: 'lead' });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'How many bass tracks do I have in this project? Report just the count.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db\\s+query|db_query|track\\s+list|sas_inspect|inspect)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/\b2\b|two/i);
});

test('answers "which scene has the most tracks?"', async ({ errantry, seed }) => {
  const verse = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Verse' });
  const chorus = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Chorus' });
  const bridge = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Bridge' });

  await seed.executeTool('scene_activate', { sceneId: verse.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'v1', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'v2', role: 'lead' });
  await seed.executeTool('scene_activate', { sceneId: chorus.sceneId });
  for (let i = 0; i < 5; i++) {
    await seed.executeTool('dsl_track_create', { name: `c${i}`, role: 'pads' });
  }
  await seed.executeTool('scene_activate', { sceneId: bridge.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'br1', role: 'drums' });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Which scene has the most tracks in this project? Name the scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db\\s+query|db_query|scene_get_tracks|sas_inspect|track\\s+list|inspect)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/Chorus/i);
});

test('answers "what tables are in the database?"', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'What tables are in the app\'s database? List the table names.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // Only db_describe_schema can answer this — no curated tool returns
  // schema metadata.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db_describe_schema|db\\s+schema)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/tracks|projects|loop_sections/i);
});

test('answers "is the system performing well?"', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Is the system performing well right now? Give me a quick health check.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(system_get_health|system\\s+health)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/healthy|degraded|unreachable/i);
});

test('answers "are any tracks muted? which ones?"', async ({ errantry, seed }) => {
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Active' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'Alive', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'Doomed', role: 'lead' });
  await seed.executeTool('dsl_track_mute', { trackId: 'Doomed', mute: true });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Are any tracks currently muted? If yes, name them.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db\\s+query|db_query|track\\s+list|scene_get_tracks|sas_inspect|inspect)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/Doomed/i);
});

test('answers "how many tracks total do I have in this project?"', async ({ errantry, seed }) => {
  const a = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'A' });
  const b = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'B' });
  await seed.executeTool('scene_activate', { sceneId: a.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'a1', role: 'bass' });
  await seed.executeTool('dsl_track_create', { name: 'a2', role: 'lead' });
  await seed.executeTool('scene_activate', { sceneId: b.sceneId });
  await seed.executeTool('dsl_track_create', { name: 'b1', role: 'drums' });
  await seed.executeTool('dsl_track_create', { name: 'b2', role: 'pads' });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'How many tracks total do I have in this project, across all scenes?',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(db\\s+query|db_query|track\\s+list|sas_inspect|inspect)',
  });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).textAnswerContains(/\b4\b|four/i);
});

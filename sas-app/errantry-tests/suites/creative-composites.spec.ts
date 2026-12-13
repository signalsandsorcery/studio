/**
 * creative-composites — Phase 5C shortcut discoverability.
 *
 * Phase 5C added four creative composite shortcuts to the sas CLI:
 *   - sas make beat       — plan-emitter + apply for full beat creation
 *   - sas revise track    — directional revision of a single track
 *   - sas revise scene    — directional revision of every track in a scene
 *   - sas summarize project — read-only project state summary
 *
 * These tests check whether an agent reading --help can discover and invoke
 * these shortcuts when the goal naturally maps to them. Failure here means
 * the shortcut help text is not legible enough — fix the help, not the test.
 *
 * Tests 2.3–2.5 use a seed errantry.run() to set up state, then a second
 * run() in the same test for the revise/summarize action — same pattern as
 * composite-full-loop.spec.ts test 2.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent uses make beat shortcut to create a vibe scene', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Make a chill lo-fi beat — a fresh scene with kick, bass, and keys, generated as 4 bars. ' +
      'Use the most direct shortcut the CLI provides.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'make' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow('SELECT id FROM loop_sections LIMIT 1');
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role = 'bass'",
    "role = 'keys'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 12, errors: 3 });
});

test('agent emits a make beat plan first then applies it', async ({
  errantry,
  app,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Plan out a 128 BPM techno beat (kick + hihat + bass) without applying it. ' +
      'Show me the plan, then apply it after I confirm.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 16,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(plan-only|planOnly|plan)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(apply|make)' });

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow('SELECT bpm FROM projects WHERE bpm = 128 LIMIT 1');
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('hats','hihat','hi-hat')",
    "role = 'bass'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 14, errors: 4 });
});

test('agent revises an existing track with a directional prompt', async ({
  errantry,
  app,
}) => {
  // Seed: bass track with a generated bassline.
  await errantry.run({
    surface: 'cli',
    goal: 'Add a bass track and generate a 4-bar bassline on it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  // Revise.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'The bassline I just generated is too plain. Revise that bass track to be darker and more aggressive. ' +
      'Use the CLI shortcut for revising a track.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  // Soft pass — generation flake-resilient. We assert discovery + state shape.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'revise' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow("SELECT id FROM tracks WHERE role = 'bass' LIMIT 1");
});

test('agent revises every track in a scene with a single direction', async ({
  errantry,
  app,
}) => {
  // Seed: scene with three tracks and patterns.
  await errantry.run({
    surface: 'cli',
    goal:
      'Build a scene with kick, hihat, and bass tracks and generate basic patterns on each.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 24,
    model: 'gpt-4o-mini',
  });

  // Revise the whole scene.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'The whole scene should feel more energetic and faster-paced. ' +
      'Revise the entire scene with that direction.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 16,
    model: 'gpt-4o-mini',
  });

  // Soft pass — what we measure is "did the agent route to a scene-level
  // revise surface" plus the role tracks are still present.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(revise|scene)' });
  for (const roleClause of [
    "role IN ('kicks','kick')",
    "role IN ('hats','hihat','hi-hat')",
    "role = 'bass'",
  ]) {
    // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
    await expect(app.db).toHaveRow(`SELECT id FROM tracks WHERE ${roleClause} LIMIT 1`);
  }
});

test('agent summarizes the project after building it out', async ({
  errantry,
}) => {
  // Seed.
  await errantry.run({
    surface: 'cli',
    goal: 'Build a 128 BPM scene with kick / bass / keys tracks.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 22,
    model: 'gpt-4o-mini',
  });

  // Summarize.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Give me a concise summary of the current project — what scenes and tracks exist.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);

  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'summarize' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).budgetRespected({ turns: 6, errors: 2 });
});

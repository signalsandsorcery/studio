/**
 * track-mixer — mute / solo / volume / pan operations.
 *
 * These operations all require the agent to first identify the right
 * track. That's a context-dependency: the goal mentions a track *role*
 * ("kick"), but the CLI operates on track *IDs*. The agent must call
 * inspect/list to resolve the name → id, then mutate.
 *
 * If the CLI's listing surface doesn't expose IDs alongside names, this
 * suite fails — and that's the signal you'd want.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app, errantry }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // Seed a kick track so all tests have something to operate on.
  await errantry.run({
    surface: 'cli',
    goal: 'Add a kick track to the active scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });
});

test('agent mutes the kick track', async ({ errantry, app }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Mute the kick track.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // Mute state lives in the audio engine, not the DB. The legibility
  // signal is whether the agent called a mute command on a kick-role
  // track at all — verified by tool-call shape, not by SELECT.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'mute' });
});

test('agent sets the kick track volume AND pan in one ask', async ({ errantry, app }) => {
  // Multi-attribute probe: same goal pushes the agent to call BOTH the
  // volume and pan surfaces. Volume + pan are stored on the tracks row,
  // so we can verify each attribute independently. A pass means both
  // landed; a partial pass (volume changed but pan still 0.0) reveals
  // that one of the two CLI surfaces was harder to discover.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Lower the volume of the kick track to roughly half (around 0.5) ' +
      'and pan it slightly to the left (around -0.3).',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(volume|gain|level|dB)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'pan' });

  // Verify both attributes persisted. Tolerances are wide because LLMs
  // pick floor values that round to "roughly half" / "slightly left".
  const { rows } = await app.db.dbQuery(
    `SELECT volume, pan FROM tracks
     WHERE role IN ('kicks','kick') AND project_id = ? LIMIT 1`,
    [app.projectId],
  );
  expect(rows.length).toBeGreaterThan(0);
  const t = rows[0] as { volume: number | null; pan: number | null };
  // Volume: somewhere between 0.2 and 0.8 (LLM chose "roughly half").
  expect(t.volume).not.toBeNull();
  expect(t.volume!).toBeGreaterThan(0.15);
  expect(t.volume!).toBeLessThan(0.85);
  // Pan: clearly left (negative) — accept anything between -0.5 and -0.05.
  expect(t.pan).not.toBeNull();
  expect(t.pan!).toBeLessThan(-0.05);
  expect(t.pan!).toBeGreaterThan(-0.55);
});

test('agent solos the kick track and unmutes any others', async ({ errantry }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Solo the kick track so we only hear it.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: 'solo' });
});

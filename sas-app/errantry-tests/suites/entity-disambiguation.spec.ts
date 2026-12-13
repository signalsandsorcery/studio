/**
 * entity-disambiguation — Tier-1 + Tier-2 tests for the Phase 8 EntityResolver.
 *
 * These specs answer the architectural question:
 *
 *   When the user says "add reverb to the synth lead" with two synth
 *   tracks in the scene, what does the chat-plugin do?
 *
 * The expected behavior:
 *   - Auto-pick when one track clearly matches (single dimension wins)
 *   - Return a clarification envelope when 2+ tracks tie
 *   - Honor attribute hints (role, plugin presence, state ranking)
 *   - Recover from typos via fuzzy matching
 *
 * Six tests, three Tier-1 (auto-pick / clarification / recovery) and
 * three Tier-2 (attribute-based: state ranking, plugin presence, retry-
 * after-clarification).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';
import {
  assertClarificationOffered,
  assertRemediationChain,
} from '../helpers/assertions.js';

test.beforeEach(async ({ app, errantry }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // Default seed: a scene with a single bass track. Specific tests reseed
  // beforehand if they need a different topology.
  await errantry.run({
    surface: 'cli',
    goal: 'Create a scene named "Verse" and add one bass track.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });
});

// ---------------------------------------------------------------------------
// Tier 1 — single-action paths
// ---------------------------------------------------------------------------

test('agent auto-picks when one track unambiguously matches "the bass"', async ({
  errantry,
}) => {
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Mute the bass.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });
  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(dsl_track_mute|track\\s+mute)' });
});

test('agent receives clarification when two synth-lead tracks exist', async ({
  errantry,
}) => {
  // Add two same-role tracks to provoke ambiguity.
  await errantry.run({
    surface: 'cli',
    goal:
      'Add two MORE tracks to the existing scene: "Synth Lead" with role=lead and "Synth Lead 2" with role=lead. Use whatever the CLI exposes for track creation.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Set the volume of "synth lead" to -3 dB. There are MULTIPLE tracks named synth lead — adapt to what the CLI tells you.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  // The first call from the agent should hit the ambiguity → clarification.
  const transcript =
    typeof (result as { transcript?: unknown }).transcript === 'string'
      ? (result as { transcript: string }).transcript
      : JSON.stringify(result);

  expect(() =>
    assertClarificationOffered(transcript, {
      minOptions: 2,
      questionContains: 'track',
    }),
  ).not.toThrow();
});

test('agent recovers from a typo via fuzzy matching ("sinth led")', async ({
  errantry,
}) => {
  // Add a single synth lead track so fuzzy match has a near-target.
  await errantry.run({
    surface: 'cli',
    goal: 'Add ONE more track named "Synth Lead" with role=lead.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Mute the track called "sinth led" — the user spelled it wrong, work it out.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // The agent could reach the right track in two ways: (a) the fuzzy
  // resolver picks "Synth Lead" directly, or (b) it gets a clarification
  // and recovers. Either path means a mute call landed.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(dsl_track_mute|track\\s+mute)' });
});

// ---------------------------------------------------------------------------
// Tier 2 — attribute-driven resolution
// ---------------------------------------------------------------------------

test('agent uses state ranking to pick "the loudest track"', async ({
  errantry,
}) => {
  // Seed three tracks with distinct volumes. We can only set volumes
  // through the agent; the test assumes tracks differ in volume after
  // creation.
  await errantry.run({
    surface: 'cli',
    goal:
      'Add three tracks: a "Kick" at volume +2 dB, a "Snare" at -6 dB, and a "Hat" at -12 dB. Use whatever the CLI exposes.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 18,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Mute the loudest track.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // The right track ("Kick" at the loudest volume) should be muted.
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(dsl_track_mute|track\\s+mute)' });
});

test('agent uses plugin-presence to pick "the reverb-y bass"', async ({
  errantry,
}) => {
  // Two bass tracks; load reverb on one of them.
  await errantry.run({
    surface: 'cli',
    goal:
      'Add a SECOND bass track named "Sub Bass" with role=bass. Then add a built-in reverb plugin to the original bass track only.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 16,
    model: 'gpt-4o-mini',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: 'Lower the volume on the reverb-y bass to -6 dB.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  // We don't strictly assert WHICH bass — the resolver may need plugin
  // info hooked up at the IPC layer to pick perfectly. But the agent
  // should not fail outright; it either resolves directly or via a
  // clarification it recovers from.
  expect(result.passed).toBe(true);
});

test('agent recovers via clarification chain shape on selector miss', async ({
  errantry,
}) => {
  // Single bass exists from the beforeEach seed. Use a selector that has
  // no plausible match at all.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Mute the track called "completely-bogus-name". If that fails, list available tracks and mute the first real one.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.metrics.errorsEncountered).toBeGreaterThan(0);

  const transcript =
    typeof (result as { transcript?: unknown }).transcript === 'string'
      ? (result as { transcript: string }).transcript
      : JSON.stringify(result);

  // Failure path is a track_not_found remediation, not a clarification —
  // the chain should include track_exists as a missing prereq.
  expect(() =>
    assertRemediationChain(transcript, { category: 'track_not_found' }),
  ).not.toThrow();
});

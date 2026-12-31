/**
 * CLI ↔ UI parity: composite workflow orchestration.
 *
 * Verifies the `workflow:completed` event fires once per composite tool
 * AFTER all child events have been emitted. The orchestrator's workflow
 * handler shows a single summary toast — without this, a long composite
 * like `compose_scene` would spam N per-child toasts.
 *
 * This spec only checks the API contract: that the tool's response
 * envelope contains a `workflow:completed` event in its `events` array.
 * The toast assertion lives in the unit test for the workflow handler
 * (see src/renderer/orchestration/__tests__/handlers/workflow-handlers.test.ts).
 */

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from './_harness';

/** The model's stand-in answers with these: chords for the scene, a kind of sound, and one note to each of four bars for a track. */
const ANSWERS = join(tmpdir(), 'composite-answers.json');

test.describe('CLI ↔ UI parity · composite workflow:completed', () => {
  test.describe.configure({ mode: 'default' });

  test.beforeAll(() => {
    writeFileSync(ANSWERS, JSON.stringify({ answers: [
      { when: 'music theory engine', content: JSON.stringify({ reasoning: 'x', genre: 'techno', key: 'A minor', progression: 'i-VI-III-VII', bpm: 126 }) },
      { when: 'Your ONLY job is to return one category name', content: 'Basses' },
      { when: '', content: JSON.stringify({ meta: { role: 'bass', key: 'A', mode: 'minor', bars: 4, time_signature: '4/4', swing: 0 },
        notes: [0, 1, 2, 3].map(bar => ({ pitch: 45, start_qn: bar * 4, dur_qn: 4, vel: 100, startBeat: bar * 4, durationBeats: 4, velocity: 100 })) }) },
    ] }));
    process.env.MOCK_LLM_BACKEND = '1'; process.env.MOCK_LLM_FIXTURE_FILE = ANSWERS;
  });
  test.afterAll(() => { delete process.env.MOCK_LLM_BACKEND; delete process.env.MOCK_LLM_FIXTURE_FILE; });

  const uniq = (): string =>
    `sas-orch-comp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  test('the compose_scene job ends with a workflow:completed event after its children', async ({
    cli,
  }) => {
    const sceneName = uniq();
    const result = await cli.execute('compose_scene', {
      description: 'orchestration test',
      sceneName,
      tracks: [
        { name: 'Bass', role: 'bass', prompt: 'simple low bass' },
      ],
    });

    const job = await cli.finish(result);
    expect(job.status, job.error).toBe('completed');

    expect(job.result?.changes?.midiSucceeded, 'the track has its notes').toHaveLength(1);
    expect(job.result?.changes?.midiFailed ?? []).toEqual([]);

    // Workflow events appear in `events` alongside child events. The
    // workflow:completed event should be the LAST one in the array
    // (composite emits it after all children settled).
    const events = (job.result as { events?: Array<{ type: string }> } | undefined)?.events ?? [];
    const lastEvent = events[events.length - 1];
    expect(lastEvent?.type).toBe('workflow:completed');
  });

  test('compose_scene with no tracks is refused before it starts', async ({
    cli,
  }) => {
    // Empty tracks array trips the input-validation guard — the workflow
    // never runs, but the registry-facing wrapper still returns success=false.
    const result = await cli.execute('compose_scene', {
      description: 'should fail',
      sceneName: uniq(),
      tracks: [],
    });

    // The wrapper short-circuits on empty tracks (handler-level guard) and
    // does NOT enter the workflow engine — so no workflow:completed event.
    // The actual workflow:completed-on-failure path requires a deeper
    // failure (e.g. no project bound, engine offline). Documenting here
    // that handler-level guards are intentionally event-free.
    expect(result.success).toBe(false);
  });
});

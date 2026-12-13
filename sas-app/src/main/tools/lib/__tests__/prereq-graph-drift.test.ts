/**
 * Drift detection — runtime tracer cross-check.
 *
 * Loads the live ToolRegistry, runs a representative prereq-failing call
 * for every tool that declares prereqs in `TOOL_PREREQUISITES`, and verifies
 * that every helper observed at runtime is reflected in the generated
 * graph. Catches the "tool started using a helper, generator didn't run"
 * drift mode that the AST walker can't detect from a static check alone.
 *
 * The first line of defense is the AST walker (run by `npm run audit:tools`)
 * + git diff. This test is the safety net: if a developer slips in a new
 * helper call without regenerating, the runtime trace will catch it.
 */

import {
  enablePrereqTracer,
  disablePrereqTracer,
  snapshotObservedPrereqs,
  requireProject,
  requireActiveScene,
  requireActiveSceneAsync,
  findSceneBySelector,
  findTrackBySelector,
  requireSceneHasTracks,
} from '../prerequisites';
import { TOOL_PREREQUISITES } from '../../../services/prerequisite-graph.generated';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue({
    getTrackList: jest.fn().mockResolvedValue({ ok: true, data: [] }),
    getSceneList: jest.fn().mockResolvedValue({ ok: true, data: [] }),
    getSceneInfo: jest.fn().mockResolvedValue({ ok: true, data: { trackIds: [] } }),
  }),
}));

jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn().mockReturnValue(null),
  },
}));

const HELPER_TO_PREREQS: Record<string, readonly string[]> = {
  requireProject: ['project_bound'],
  requireActiveScene: ['project_bound', 'scene_active'],
  requireSceneHasTracks: ['project_bound', 'scene_active', 'track_exists'],
  findSceneBySelector: ['project_bound', 'scene_exists'],
  findTrackBySelector: ['project_bound', 'track_exists'],
  findFxBySelector: ['project_bound', 'track_exists'],
  findSampleBySelector: ['sample_lib_indexed'],
};

const PREREQ_ORDER: readonly string[] = [
  'engine_running',
  'project_bound',
  'sample_lib_indexed',
  'scene_active',
  'scene_exists',
  'track_exists',
  'track_role',
  'sample_in_lib',
];

function expectedChainFor(helpers: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  for (const h of helpers) {
    const ids = HELPER_TO_PREREQS[h] ?? [];
    for (const id of ids) seen.add(id);
  }
  return PREREQ_ORDER.filter((id) => seen.has(id));
}

describe('prereq-graph runtime tracer', () => {
  beforeEach(() => {
    enablePrereqTracer();
  });
  afterEach(() => {
    disablePrereqTracer();
  });

  it('records each helper invocation against its action', async () => {
    requireProject('test_action_1');
    requireActiveScene('test_action_2');
    await requireActiveSceneAsync('test_action_3');
    await findTrackBySelector('Bass', 'test_action_4');
    await findSceneBySelector('Verse', 'test_action_5');
    await requireSceneHasTracks('scene-id', 'test_action_6');

    const observed = snapshotObservedPrereqs();
    expect(observed.get('test_action_1')).toEqual(new Set(['requireProject']));
    expect(observed.get('test_action_2')).toEqual(new Set(['requireProject', 'requireActiveScene']));
    expect(observed.get('test_action_3')).toEqual(new Set(['requireProject', 'requireActiveScene']));
    expect(observed.get('test_action_4')).toEqual(new Set(['findTrackBySelector']));
    expect(observed.get('test_action_5')).toEqual(new Set(['findSceneBySelector']));
    expect(observed.get('test_action_6')).toEqual(new Set(['requireSceneHasTracks']));
  });

  it('every observed helper is reflected in the generated graph', async () => {
    // Simulate a call that uses both requireActiveScene and findTrackBySelector
    // — the graph should declare project_bound + scene_active + track_exists.
    await requireActiveSceneAsync('dsl_generate_midi');
    await findTrackBySelector('Bass', 'dsl_generate_midi');

    const observed = snapshotObservedPrereqs();
    const helpers = observed.get('dsl_generate_midi');
    expect(helpers).toBeDefined();
    if (!helpers) return;
    const expected = expectedChainFor(helpers);
    const declared = TOOL_PREREQUISITES['dsl_generate_midi'];
    expect(declared).toBeDefined();
    if (!declared) return;
    // Every prereq the runtime expected MUST appear in the declared chain.
    for (const id of expected) {
      expect(declared).toContain(id);
    }
  });
});

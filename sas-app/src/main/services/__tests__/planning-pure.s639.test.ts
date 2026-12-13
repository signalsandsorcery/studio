/** @jest-environment node */
import { expect, it, jest } from '@jest/globals';
for (const forbidden of ['../tool-registry', '../prerequisite-graph', '../checkpoint-service', '../plan-executor', '../agent-trace-recorder']) {
  jest.doMock(forbidden, () => { throw new Error(`Forbidden runtime import: ${forbidden}`); });
}
jest.mock('../../../music-engine/services/project-binding-service', () => { throw new Error('binding import forbidden'); });
jest.mock('../../../audio-engine/engine-client', () => { throw new Error('engine import forbidden'); });
jest.mock('electron', () => { throw new Error('Electron import forbidden'); });
it('pure builder, validator and formatter import and execute without runtime services', async () => {
  const { createPlanArtifact } = await import('../plan-create');
  const { validatePlanPure } = await import('../plan-validation-pure');
  const { formatProjectSummary } = await import('../project-summary-format');
  const result = createPlanArtifact({ type: 'scene_create' });
  const plan = result.changes!.plan as import('../../../shared/types/agent-plan').Plan;
  expect(result.success).toBe(true);
  const validation = await validatePlanPure(plan, { boundProject: null, scenes: [], tracks: [] }, { has: () => true, getOutputProperties: () => undefined });
  expect(validation.errors.some(e => e.code === 'missing_precondition')).toBe(true);
  expect(formatProjectSummary({ project: { name: 'Empty' }, state: { scenes: [], tracks: [] }, checkpoints: null, verbosity: 'concise' })).toContain('Checkpoint history is unavailable');
});

/**
 * @jest-environment node
 *
 * The scope-matched UI echo (mgmt ruling on the S-393 live replay, option (a)): a local-owner UI write right after
 * one of the run's agent intents, writing one of that intent's declared field concepts, is the app's echo of the
 * agent's act — reported, never collateral. Anything else stays unattributed.
 */
import { detectCollateral, ECHO_WINDOW_MS } from '../collateral';
import type { IntentRow, ManifestTool } from '../door';

const agent = { participantId: 'local:cli-door', kind: 'agent' as const, surface: 'http' as const, verified: true, runId: 'run_1' };
const owner = { participantId: 'local:owner', kind: 'human' as const, surface: 'ui' as const, verified: true };
const T0 = Date.parse('2026-10-25T14:00:00.000Z');
const iso = (ms: number): string => new Date(T0 + ms).toISOString();
let seq = 0;
function row(tool: string, actor: IntentRow['actor'], atMs: number, fields: string[] | null, extra: Partial<IntentRow> = {}): IntentRow {
  seq += 1;
  return {
    seq, intentId: `int_${seq}`, projectId: 'p1', actor, tool, params: {}, status: 'applied', error: null, eventTypes: [],
    startedAt: iso(atMs), endedAt: iso(atMs + 30), fieldKeys: fields ? { fields } : null, ...extra,
  };
}
const manifest = new Map<string, ManifestTool>();
const run = (rows: IntentRow[]) => detectCollateral({ intents: rows, runId: 'run_1', projectId: 'p1', harnessIntentIds: new Set(), forbidTools: [], manifest });

describe('UI echo of an agent intent (scope-matched)', () => {
  it('the deck following the agent\'s scene_activate (same field, right after) is an echo, not collateral', () => {
    const a = row('scene_activate', agent, 0, ['project.activeScene']);
    const deck = row('deck:setActiveScene', owner, 600, ['project.activeScene']);
    const r = run([a, deck]);
    expect(r.ok).toBe(true);
    expect(r.findings).toEqual([]);
    expect(r.intents).toMatchObject({ unattributed: 0, echoes: 1 });
    expect(r.echoes).toEqual([{ seq: deck.seq, intentId: deck.intentId, tool: 'deck:setActiveScene', echoOf: a.intentId, fields: ['project.activeScene'] }]);
  });

  it.each([
    ['outside the window', row('deck:setActiveScene', owner, ECHO_WINDOW_MS + 1000, ['project.activeScene'])],
    ['a different field', row('track:setMute', owner, 500, ['track.mute'])],
    ['no declared field', row('store:delete', owner, 500, null)],
    ['BEFORE the agent intent ended', row('deck:setActiveScene', owner, 10, ['project.activeScene'])],
    ['not the local owner at the UI', row('deck:setActiveScene', { ...owner, surface: 'plugin' }, 500, ['project.activeScene'])],
  ])('%s → still unattributed collateral', (_label, other) => {
    const a = row('scene_activate', agent, 0, ['project.activeScene']);
    const r = run([a, other]);
    expect(r.ok).toBe(false);
    expect(r.intents).toMatchObject({ unattributed: 1, echoes: 0 });
  });

  it('what the owner does in the app before the first write of the agent is setup; another participant\'s write is not', () => {
    const scene = row('scene:create', owner, -1000, null);
    const a = row('scene_activate', agent, 0, ['project.activeScene']);
    expect(run([scene, a])).toMatchObject({ ok: true, findings: [], intents: { setup: 1, unattributed: 0 } });
    const plugin = row('scene:create', { ...owner, surface: 'plugin' }, -1000, null);
    expect(run([plugin, a])).toMatchObject({ ok: false, intents: { setup: 0, unattributed: 1 } });
    expect(run([scene])).toMatchObject({ ok: false, intents: { setup: 0, unattributed: 1 } });
  });

  it('only an APPLIED intent of THIS run can be echoed', () => {
    const failed = row('scene_activate', agent, 0, ['project.activeScene'], { status: 'failed' });
    const otherRun = row('scene_activate', { ...agent, runId: 'run_2' }, 0, ['project.activeScene']);
    const deck = row('deck:setActiveScene', owner, 500, ['project.activeScene']);
    expect(run([failed, otherRun, deck]).intents).toMatchObject({ echoes: 0 });
  });
});

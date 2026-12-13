/**
 * S-918: the scene-switch trace is silent unless SAS_TRACE_SCENE_SWITCH=1, and when on its lines are short, prefixed
 * and carry no payloads.
 */
import {
  SCENE_SWITCH_TRACE_ENV,
  TRACE_MAX_CHARS,
  TRACE_PREFIX,
  compactParams,
  resetSceneSwitchTraceClock,
  traceEngineEvent,
  traceLevelStream,
  traceRpcReply,
  traceRpcSend,
  traceSceneSwitchDecision,
} from '../scene-switch-trace';

const SCENE = 'ba7c2791-e1ec-4432-868c-2aa74031791e';

describe('S-918 scene-switch trace', () => {
  const saved = process.env[SCENE_SWITCH_TRACE_ENV];
  let lines: string[];
  const log = (l: string): void => {
    lines.push(l);
  };
  beforeEach(() => {
    lines = [];
    resetSceneSwitchTraceClock();
  });
  afterAll(() => {
    if (saved === undefined) delete process.env[SCENE_SWITCH_TRACE_ENV];
    else process.env[SCENE_SWITCH_TRACE_ENV] = saved;
  });

  function everyKind(): void {
    traceRpcSend('scene.activate', { sceneId: SCENE }, 7, log);
    traceRpcReply('scene.activate', 7, { ok: true }, 3.4, log);
    traceEngineEvent('sceneActivated', { sceneId: SCENE }, log);
    traceLevelStream('panelBusLevels', { buses: [{ panelBusId: SCENE, leftDb: -6, rightDb: -9 }] }, log, 1000);
    traceSceneSwitchDecision('a decision', log);
  }

  it('writes nothing when the variable is unset', () => {
    delete process.env[SCENE_SWITCH_TRACE_ENV];
    const spy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    everyKind();
    traceRpcSend('scene.activate', { sceneId: SCENE }, 8); // the default logger too
    expect(lines).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('writes nothing for any value but 1', () => {
    process.env[SCENE_SWITCH_TRACE_ENV] = 'true';
    everyKind();
    expect(lines).toEqual([]);
  });

  it('when on: one prefixed line per entry, ids at 8 characters, ms timestamps', () => {
    process.env[SCENE_SWITCH_TRACE_ENV] = '1';
    everyKind();
    expect(lines).toHaveLength(5);
    for (const l of lines) {
      expect(l.startsWith(`${TRACE_PREFIX} +`)).toBe(true);
      expect(l).toMatch(/ \+\d+ms /);
      expect(l).not.toContain(SCENE);
    }
    expect(lines[0]).toContain('rpc> #7 scene.activate {"sceneId":"ba7c2791"}');
    expect(lines[1]).toContain('rpc< #7 scene.activate ok 3ms');
    expect(lines[2]).toContain('event sceneActivated {"sceneId":"ba7c2791"}');
    expect(lines[3]).toContain('levels panelBusLevels ba7c2791:-6');
    expect(lines[4]).toContain('decide a decision');
  });

  it('skips polling RPCs, summarises level streams once a second, caps the line', () => {
    process.env[SCENE_SWITCH_TRACE_ENV] = '1';
    traceRpcSend('audio.getAllMeterLevels', {}, 1, log);
    traceEngineEvent('panelBusLevels', { buses: [] }, log);
    traceLevelStream('panelBusLevels', { buses: [] }, log, 5000);
    traceLevelStream('panelBusLevels', { buses: [] }, log, 5500);
    traceLevelStream('panelBusLevels', { buses: [] }, log, 6000);
    expect(lines).toHaveLength(2);
    traceRpcSend('intent.apply', { label: 'x'.repeat(40), ops: Array.from({ length: 50 }, () => ({ sceneId: SCENE, name: 'y'.repeat(40) })) }, 2, log);
    expect(lines[2].length).toBeLessThanOrEqual(TRACE_MAX_CHARS);
  });

  it('drops payloads and cuts long values', () => {
    const s = compactParams({ state: 'AAAA'.repeat(100), stateRef: 'plugin-state/abc.bin', data: { big: 1 }, slots: [1, 2, 3, 4, 5, 6] });
    expect(s).toContain('"state":"<payload>"');
    expect(s).toContain('"data":"<payload>"');
    expect(s).toContain('"slots":[1,2,3,4,"+2"]');
    expect(s).not.toContain('AAAA');
  });
});

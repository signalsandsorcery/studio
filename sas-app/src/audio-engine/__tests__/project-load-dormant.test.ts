/**
 * S-140: `project.load` carries the frozen tracks to keep dormant (engine L1)
 * only when there are some — otherwise the request is exactly what it always
 * was, which is also all an older engine reads (D-045). Through the real
 * composed EngineClient; only the socket is faked.
 */
import { describe, it, expect } from '@jest/globals';

import { EngineClient } from '../engine-client';

function engineAnswering(result: unknown): { eng: EngineClient; sent: Array<{ method: string; params: unknown }> } {
  const eng = new EngineClient();
  const sent: Array<{ method: string; params: unknown }> = [];
  (eng as unknown as { sendRequest: (m: string, p: unknown) => Promise<unknown> }).sendRequest = async (method, params) => {
    sent.push({ method, params });
    return { jsonrpc: '2.0', id: 1, result };
  };
  return { eng, sent };
}

describe('projectLoad — dormant frozen tracks (S-140)', () => {
  it('sends dormantTracks {sasTrackId, engineTrackId?} and hands back the engine\'s dormant echo', async () => {
    const echo = { dormant: { tracks: [{ sasTrackId: 'uuid-1', trackId: '1712', plugins: 2 }], plugins: 2 } };
    const { eng, sent } = engineAnswering(echo);
    const res = await eng.projectLoad('/p/boomfap.sasproj', { dormantTracks: [{ sasTrackId: 'uuid-1', engineTrackId: '1712' }, { sasTrackId: 'uuid-2' }] });
    expect(sent).toEqual([
      { method: 'project.load', params: { filePath: '/p/boomfap.sasproj', dormantTracks: [{ sasTrackId: 'uuid-1', engineTrackId: '1712' }, { sasTrackId: 'uuid-2' }] } },
    ]);
    expect(res).toEqual({ ok: true, data: echo });
  });

  it('no frozen tracks (or none passed): exactly { filePath }', async () => {
    const { eng, sent } = engineAnswering({});
    await eng.projectLoad('/p/a.sasproj');
    await eng.projectLoad('/p/b.sasproj', { dormantTracks: [] });
    expect(sent.map((s) => s.params)).toEqual([{ filePath: '/p/a.sasproj' }, { filePath: '/p/b.sasproj' }]);
  });
});

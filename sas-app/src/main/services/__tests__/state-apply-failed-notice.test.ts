/**
 * @jest-environment node
 *
 * S-277 — the user notice on the engine's `pluginStateApplyFailed` (S-275), fed the CAPTURED event:
 * `<plugin> on "<track>" didn't load its sound; try again`, the track named from the project's own
 * rows (real migrated SQLite), once per failed apply.
 */
import * as fs from 'fs';
import * as path from 'path';

import type { EngineEventListener } from '../state-apply-verdict';
import { startStateApplyFailedNotice, stateApplyFailedMessage } from '../state-apply-failed-notice';
import { seedArrangerProject, type SeededArrangerProject } from '../arranger/__tests__/arranger-stem-fixtures';

const EVENT = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 's275', 's275-event-pluginStateApplyFailed.json'), 'utf8')) as {
  event: string;
  params: Record<string, unknown>;
};

let p: SeededArrangerProject;
let emit: (params: Record<string, unknown>, eventName?: string) => void;
let notices: string[];
let stop: () => void;

beforeEach(async () => {
  p = await seedArrangerProject('s277');
  // The captured event names engine track 1017: make it this project's "Kick".
  p.db.prepare('UPDATE tracks SET engine_track_id = ? WHERE id = ? AND project_id = ?').run('1017', p.tracks.a1, p.projectId);
  notices = [];
  const listeners = new Set<EngineEventListener>();
  emit = (params, eventName = EVENT.event): void => {
    for (const l of listeners) l({ eventName, params });
  };
  stop = startStateApplyFailedNotice({
    onEngineEvent: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    currentProjectId: () => p.projectId,
    db: () => p.db,
    notify: (m) => notices.push(m),
  });
});
afterEach(() => {
  stop();
  p.destroy();
});

describe('the notice', () => {
  it('the captured event → one plain sentence naming the plugin and the track', () => {
    emit(EVENT.params);
    expect(notices).toEqual(['Rift on "Kick" didn\'t load its sound; try again']);
  });

  it('once per failed apply: the same event again says nothing; a new apply is a new notice', () => {
    emit(EVENT.params);
    emit(EVENT.params);
    expect(notices).toHaveLength(1);
    emit({ ...EVENT.params, applyId: 2 });
    expect(notices).toHaveLength(2);
  });

  it("a track outside this project isn't named (project-scoped); other events are ignored", () => {
    emit({ ...EVENT.params, trackId: '4242' });
    emit({ ...EVENT.params, applyId: 9 }, 'pluginRestoreSettled');
    expect(notices).toEqual(["Rift didn't load its sound; try again"]);
    expect(stateApplyFailedMessage('Kontakt 8', 'Ensemble v3')).toBe('Kontakt 8 on "Ensemble v3" didn\'t load its sound; try again');
  });
});

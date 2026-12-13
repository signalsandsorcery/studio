/**
 * Regression tests for the cross-machine release git-preflight.
 *
 * The bugs these lock down (all from hand-cutting releases across a Mac and a
 * Windows box):
 *   - A detached HEAD in the docs repo aborting the release AFTER the 1 GB
 *     upload, with the confusing message "on branch ''".
 *   - The monorepo having NO detached/wrong-branch/diverged guard at all, so a
 *     version-bump commit could land off `main` and `git push origin main`
 *     silently push stale content.
 *
 * `analyzeGitState` is the pure classifier (snapshot → verdict); most cases are
 * exercised there. `runGitPreflight` is the gather→fix→re-gather loop, driven
 * here by a synthetic in-memory git so no real repo is touched.
 */

// eslint-disable-next-line @typescript-eslint/no-var-requires
const preflight = require('../utils/git-preflight');

const { analyzeGitState, runGitPreflight } = preflight;

interface GitState {
  isRepo: boolean;
  branch?: string;
  detached?: boolean;
  headShort?: string;
  remoteTracks?: boolean;
  ahead?: number;
  behind?: number;
  headOnRemote?: boolean;
  dirty?: boolean;
  submoduleDirty?: boolean;
  inProgress?: string | null;
}

const CLEAN_MAIN: GitState = {
  isRepo: true,
  branch: 'main',
  detached: false,
  headShort: 'abc1234',
  remoteTracks: true,
  ahead: 0,
  behind: 0,
  headOnRemote: true,
  dirty: false,
  submoduleDirty: false,
  inProgress: null,
};

const analyze = (
  overrides: Partial<GitState>,
  opts: { requiredBranch?: string; mode?: string; allowStash?: boolean } = {}
) =>
  analyzeGitState(
    { ...CLEAN_MAIN, ...overrides },
    { requiredBranch: 'main', mode: 'aggressive', ...opts }
  );

const codes = (arr: Array<{ code: string }>): string[] => arr.map((x) => x.code);

describe('analyzeGitState — clean repo', () => {
  it('on main, synced, clean → nothing to do', () => {
    const v = analyze({});
    expect(v.blockers).toHaveLength(0);
    expect(v.actions).toHaveLength(0);
    expect(v.warnings).toHaveLength(0);
  });

  it('not a git work tree → NOT_A_REPO blocker', () => {
    const v = analyzeGitState({ isRepo: false }, { requiredBranch: 'main' });
    expect(codes(v.blockers)).toEqual(['NOT_A_REPO']);
  });
});

describe('analyzeGitState — detached HEAD', () => {
  it('detached but already on origin/main → auto checkout (aggressive)', () => {
    const v = analyze({ detached: true, branch: '', headOnRemote: true, behind: 0 });
    expect(v.blockers).toHaveLength(0);
    expect(v.actions).toHaveLength(1);
    expect(v.actions[0].do).toBe('checkout');
  });

  it('detached on origin/main, instruct mode → blocker, never mutates', () => {
    const v = analyze(
      { detached: true, branch: '', headOnRemote: true },
      { mode: 'instruct' }
    );
    expect(v.actions).toHaveLength(0);
    expect(codes(v.blockers)).toEqual(['DETACHED_HEAD']);
    expect(v.blockers[0].remedy).toContain('git checkout main');
  });

  it('detached with unpushed commits → hard block, no auto-fix', () => {
    const v = analyze({
      detached: true,
      branch: '',
      headOnRemote: false,
      ahead: 2,
    });
    expect(v.actions).toHaveLength(0);
    expect(codes(v.blockers)).toEqual(['DETACHED_WITH_COMMITS']);
  });

  it('detached + dirty + on origin/main → stash BEFORE checkout', () => {
    const v = analyze(
      { detached: true, branch: '', headOnRemote: true, dirty: true },
      { allowStash: true }
    );
    expect(v.actions.map((a: { do: string }) => a.do)).toEqual(['stash', 'checkout']);
  });
});

describe('analyzeGitState — wrong branch', () => {
  it('on a feature branch → WRONG_BRANCH blocker (deliberate decision)', () => {
    const v = analyze({ branch: 'feature/x', detached: false });
    expect(codes(v.blockers)).toEqual(['WRONG_BRANCH']);
    expect(v.actions).toHaveLength(0);
  });
});

describe('analyzeGitState — sync state', () => {
  it('behind only → auto fast-forward (aggressive)', () => {
    const v = analyze({ behind: 7 });
    expect(v.blockers).toHaveLength(0);
    expect(v.actions).toHaveLength(1);
    expect(v.actions[0].do).toBe('ff-pull');
  });

  it('behind only, instruct mode → blocker with pull remedy', () => {
    const v = analyze({ behind: 7 }, { mode: 'instruct' });
    expect(codes(v.blockers)).toEqual(['BEHIND']);
    expect(v.blockers[0].remedy).toContain('--ff-only');
  });

  it('diverged (ahead AND behind) → DIVERGED blocker, never auto', () => {
    const v = analyze({ ahead: 2, behind: 3 });
    expect(codes(v.blockers)).toEqual(['DIVERGED']);
    expect(v.actions).toHaveLength(0);
  });

  it('ahead only → warning, release will push', () => {
    const v = analyze({ ahead: 2 });
    expect(v.blockers).toHaveLength(0);
    expect(v.actions).toHaveLength(0);
    expect(codes(v.warnings)).toEqual(['AHEAD']);
  });

  it('offline (origin/main unresolved) → warning, not a blocker', () => {
    const v = analyze({ remoteTracks: false });
    expect(v.blockers).toHaveLength(0);
    expect(codes(v.warnings)).toEqual(['OFFLINE']);
  });
});

describe('analyzeGitState — working tree', () => {
  it('dirty with allowStash → stash action', () => {
    const v = analyze({ dirty: true }, { allowStash: true });
    expect(v.actions.map((a: { do: string }) => a.do)).toEqual(['stash']);
  });

  it('dirty WITHOUT allowStash (monorepo) → warn only, never stash', () => {
    const v = analyze({ dirty: true }, { allowStash: false });
    expect(v.actions).toHaveLength(0);
    expect(codes(v.warnings)).toEqual(['DIRTY']);
  });

  it('submodule-only dirtiness → SUBMODULE_DIRTY warning, untouched', () => {
    const v = analyze({ dirty: false, submoduleDirty: true });
    expect(v.actions).toHaveLength(0);
    expect(codes(v.warnings)).toEqual(['SUBMODULE_DIRTY']);
  });
});

describe('analyzeGitState — in-progress operations short-circuit', () => {
  it('rebase in progress → IN_PROGRESS_REBASE and nothing else', () => {
    const v = analyze({ inProgress: 'rebase', behind: 5, dirty: true });
    expect(codes(v.blockers)).toEqual(['IN_PROGRESS_REBASE']);
    expect(v.actions).toHaveLength(0);
    expect(v.warnings).toHaveLength(0);
  });

  it('cherry-pick in progress → normalized code', () => {
    const v = analyze({ inProgress: 'cherry-pick' });
    expect(codes(v.blockers)).toEqual(['IN_PROGRESS_CHERRY_PICK']);
  });
});

/** A synthetic in-memory git the preflight loop can drive. */
function makeFakeGit(state: Record<string, unknown>): {
  run: (args: string[]) => { code: number; stdout: string; stderr: string };
  calls: string[][];
} {
  const calls: string[][] = [];
  const ok = (stdout = '', code = 0) => ({ code, stdout, stderr: code ? stdout : '' });
  const run = (args: string[]): { code: number; stdout: string; stderr: string } => {
    calls.push(args);
    const cmd = args.join(' ');
    if (cmd === 'rev-parse --is-inside-work-tree') {
      return state.isRepo === false ? ok('', 1) : ok('true');
    }
    if (cmd.startsWith('fetch ')) return ok('', state.fetchFails ? 1 : 0);
    if (cmd === 'branch --show-current') return ok(String(state.branch ?? ''));
    if (cmd === 'rev-parse --short HEAD') return ok(String(state.head ?? 'deadbee'));
    if (cmd === 'rev-parse --verify --quiet origin/main') {
      return state.remoteTracks === false ? ok('', 1) : ok('remotesha');
    }
    if (cmd === 'rev-list --count origin/main..HEAD') return ok(String(state.ahead ?? 0));
    if (cmd === 'rev-list --count HEAD..origin/main') return ok(String(state.behind ?? 0));
    if (cmd === 'merge-base --is-ancestor HEAD origin/main') {
      return ok('', state.headOnRemote ? 0 : 1);
    }
    if (cmd.startsWith('diff') && cmd.includes('ignore-submodules=all')) {
      return ok('', state.dirty ? 1 : 0);
    }
    if (cmd.startsWith('diff') && cmd.includes('ignore-submodules=none')) {
      return ok('', state.dirty || state.submoduleDirty ? 1 : 0);
    }
    if (cmd === 'rev-parse --absolute-git-dir') {
      return ok(String(state.gitDir ?? '/no/such/dir/.git'));
    }
    // Auto-fix actions mutate the fake repo:
    if (cmd.startsWith('stash push')) {
      state.dirty = false;
      return ok();
    }
    if (cmd === 'checkout main') {
      state.branch = 'main';
      state.detached = false;
      if (typeof state.onCheckout === 'function') {
        (state.onCheckout as (s: Record<string, unknown>) => void)(state);
      }
      return ok();
    }
    if (cmd.startsWith('pull --ff-only')) {
      if (state.ffFails) return ok('local changes would be overwritten', 1);
      state.behind = 0;
      return ok();
    }
    return ok();
  };
  return { run, calls };
}

describe('runGitPreflight — orchestration loop', () => {
  const silent = (): void => {};

  it('converges: detached → checkout main → fast-forward → done', async () => {
    // Docs incident: detached at a sha on origin/main; local main is 7 behind.
    const fake = makeFakeGit({
      branch: '',
      headOnRemote: true,
      behind: 0, // detached HEAD equals an origin/main commit
      dirty: false,
      // After checkout, we're on a local main that trails origin/main by 7.
      onCheckout: (s: Record<string, unknown>) => {
        s.behind = 7;
      },
    });

    await expect(
      runGitPreflight({
        repoPath: '/fake/docs',
        repoName: 'docs',
        requiredBranch: 'main',
        allowStash: true,
        run: fake.run,
        log: silent,
      })
    ).resolves.toBeUndefined();

    const executed = fake.calls.map((c) => c.join(' '));
    expect(executed).toContain('checkout main');
    expect(executed).toContain('pull --ff-only origin main');
  });

  it('clean repo → resolves without any mutating git calls', async () => {
    const fake = makeFakeGit({ branch: 'main', headOnRemote: true, behind: 0 });
    await runGitPreflight({
      repoPath: '/fake',
      repoName: 'app',
      requiredBranch: 'main',
      run: fake.run,
      log: silent,
    });
    const executed = fake.calls.map((c) => c.join(' '));
    expect(executed).not.toContain('checkout main');
    expect(executed.some((c) => c.startsWith('pull'))).toBe(false);
    expect(executed.some((c) => c.startsWith('stash'))).toBe(false);
  });

  it('diverged repo → rejects and never mutates', async () => {
    const fake = makeFakeGit({ branch: 'main', headOnRemote: true, ahead: 2, behind: 3 });
    await expect(
      runGitPreflight({
        repoPath: '/fake',
        repoName: 'app',
        requiredBranch: 'main',
        run: fake.run,
        log: silent,
      })
    ).rejects.toThrow(/diverged/i);
    const executed = fake.calls.map((c) => c.join(' '));
    expect(executed.some((c) => c.startsWith('pull'))).toBe(false);
  });

  it('instruct mode → blocks a detached repo instead of checking out', async () => {
    const fake = makeFakeGit({ branch: '', headOnRemote: true });
    await expect(
      runGitPreflight({
        repoPath: '/fake',
        repoName: 'app',
        requiredBranch: 'main',
        mode: 'instruct',
        run: fake.run,
        log: silent,
      })
    ).rejects.toThrow(/detached/i);
    expect(fake.calls.map((c) => c.join(' '))).not.toContain('checkout main');
  });

  it('a failed fast-forward is upgraded to a thrown, actionable error', async () => {
    const fake = makeFakeGit({ branch: 'main', headOnRemote: true, behind: 4, ffFails: true });
    await expect(
      runGitPreflight({
        repoPath: '/fake',
        repoName: 'app',
        requiredBranch: 'main',
        run: fake.run,
        log: silent,
      })
    ).rejects.toThrow(/pull --rebase/i);
  });
});

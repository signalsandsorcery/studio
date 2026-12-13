'use strict';

/**
 * git-preflight — cross-machine git-state hardening for the release pipeline.
 *
 * WHY THIS EXISTS
 * ---------------
 * Releases are cut by hand-jumping between a Mac and a Windows box. The
 * push/pull/checkout churn between machines routinely leaves one of the two
 * repos the release touches (the sas-platform monorepo and the
 * signals-and-sorcery-docs repo) in a state the release cannot safely proceed
 * from:
 *   - detached HEAD          (e.g. after checking out a tag / a pulled sha)
 *   - a feature branch        (not the `main` that releases publish from)
 *   - behind origin/main      (stale checkout — the double-bump footgun)
 *   - diverged from origin     (local + remote both moved → push fails non-ff)
 *   - a half-finished rebase/merge left over from a cross-machine switch
 *
 * Historically each of these surfaced late (often AFTER a 20-minute build and a
 * 1 GB upload) with a confusing message — the detached-HEAD case literally
 * printed "on branch ''" because `git branch --show-current` is empty when
 * detached.
 *
 * DESIGN
 * ------
 * `analyzeGitState()` is a PURE classifier: snapshot in → verdict out
 * ({ blockers, actions, warnings }). No I/O, fully unit-testable.
 *
 * `gatherGitState()` collects the snapshot via an injected `run()` (so tests
 * feed synthetic git output). `runGitPreflight()` is the orchestrator: it
 * gathers → analyzes → auto-applies the safe fixes → re-gathers, iterating to a
 * fixpoint (a detached HEAD that is behind resolves in two passes: checkout
 * main, then fast-forward). Blockers throw; warnings are logged.
 *
 * SAFETY FLOOR (applies even in the most aggressive mode)
 * -------------------------------------------------------
 * Auto-fixes NEVER destroy or orphan commits. Only provably-safe mechanical
 * states are auto-fixed:
 *   - detached HEAD whose commit is already contained in origin/main → checkout
 *   - strictly-behind-and-fast-forwardable                          → pull --ff-only
 *   - a dirty tree, ONLY where the caller opts in (`allowStash`)     → stash
 * Anything that could lose work or needs human judgement HARD-BLOCKS with the
 * exact remedy command:
 *   - diverged (ahead AND behind)
 *   - detached HEAD carrying commits NOT on origin/main
 *   - a rebase/merge/cherry-pick/revert/bisect in progress
 *   - sitting on the wrong named branch
 */

const path = require('path');
const fs = require('fs');

/**
 * @typedef {Object} GitState
 * @property {boolean} isRepo
 * @property {string}  [branch]          current branch ('' when detached)
 * @property {boolean} [detached]
 * @property {string}  [headShort]       short sha of HEAD
 * @property {boolean} [remoteTracks]    origin/<requiredBranch> resolved (fetch ok)
 * @property {number}  [ahead]           commits on HEAD not on origin/<requiredBranch>
 * @property {number}  [behind]          commits on origin/<requiredBranch> not on HEAD
 * @property {boolean} [headOnRemote]    HEAD is an ancestor of origin/<requiredBranch>
 * @property {boolean} [dirty]           tracked-file modifications (submodules excluded)
 * @property {boolean} [submoduleDirty]  ONLY submodule pointer(s) changed
 * @property {?string} [inProgress]      'rebase'|'merge'|'cherry-pick'|'revert'|'bisect'|null
 */

/**
 * @typedef {Object} Verdict
 * @property {Array<{code:string,message:string,remedy:string}>} blockers
 * @property {Array<{do:string,code:string,message:string}>}     actions
 * @property {Array<{code:string,message:string}>}               warnings
 */

/**
 * Pure classifier. Given a snapshot, decide what (if anything) to do.
 *
 * @param {GitState} state
 * @param {Object}   opts
 * @param {string}   opts.requiredBranch   branch releases publish from (e.g. 'main')
 * @param {('aggressive'|'safe'|'instruct')} [opts.mode='aggressive']
 *        aggressive/safe: emit auto-fix actions for safe states.
 *        instruct: never mutate — emit those same states as blockers-with-remedy.
 * @param {boolean}  [opts.allowStash=false]  may we stash a dirty tree to unblock?
 * @returns {Verdict}
 */
function analyzeGitState(state, opts) {
  const req = opts.requiredBranch;
  const mode = opts.mode || 'aggressive';
  const allowStash = !!opts.allowStash;

  /** @type {Verdict} */
  const verdict = { blockers: [], actions: [], warnings: [] };

  if (!state || state.isRepo === false) {
    verdict.blockers.push({
      code: 'NOT_A_REPO',
      message: 'not a git work tree',
      remedy: 'expected a git repository here — check the path / clone it',
    });
    return verdict;
  }

  // A half-finished operation is never safe to auto-resolve: aborting could
  // throw away a conflict resolution in progress. Stop and let a human finish.
  if (state.inProgress) {
    const op = state.inProgress;
    verdict.blockers.push({
      code: `IN_PROGRESS_${op.toUpperCase().replace(/-/g, '_')}`,
      message: `a ${op} is in progress`,
      remedy: `finish it (git ${op} --continue) or abandon it (git ${op} --abort), then re-run`,
    });
    return verdict; // branch/sync reasoning is meaningless mid-operation
  }

  // --- Branch identity -----------------------------------------------------
  let queuedCheckout = false;
  if (state.detached) {
    if (state.headOnRemote) {
      // HEAD's content is already contained in origin/<req>; moving onto the
      // branch ref orphans nothing.
      queuedCheckout = emitFixable(verdict, mode, {
        do: 'checkout',
        code: 'DETACHED_HEAD',
        message: `detached HEAD at ${state.headShort} (already on origin/${req} — safe to switch)`,
        remedy: `git checkout ${req}`,
      });
    } else {
      verdict.blockers.push({
        code: 'DETACHED_WITH_COMMITS',
        message: `detached HEAD at ${state.headShort} carries ${state.ahead || 0} commit(s) not on origin/${req}`,
        remedy: `save them first — git branch <name> ${state.headShort} (or cherry-pick onto ${req}) — then git checkout ${req}`,
      });
      return verdict; // never touch a tree with unpushed detached work
    }
  } else if (state.branch !== req) {
    // A named feature branch is a deliberate state; which branch to release
    // from is a human decision, so block rather than silently switch.
    verdict.blockers.push({
      code: 'WRONG_BRANCH',
      message: `on branch '${state.branch}', not '${req}'`,
      remedy: `switch deliberately: git checkout ${req} (releases publish from ${req})`,
    });
    return verdict;
  }

  // --- Sync vs origin ------------------------------------------------------
  // Skip when we've queued a checkout: ahead/behind were measured against the
  // detached HEAD and will be re-measured on the next pass once we're on <req>.
  if (!queuedCheckout) {
    if (!state.remoteTracks) {
      verdict.warnings.push({
        code: 'OFFLINE',
        message: `could not resolve origin/${req} (offline or no upstream) — skipping sync checks`,
      });
    } else if (state.ahead > 0 && state.behind > 0) {
      verdict.blockers.push({
        code: 'DIVERGED',
        message: `diverged from origin/${req}: ${state.ahead} ahead, ${state.behind} behind (the release push would be rejected non-fast-forward)`,
        remedy: `git pull --rebase origin ${req}, resolve any conflicts, then re-run`,
      });
    } else if (state.behind > 0) {
      emitFixable(verdict, mode, {
        do: 'ff-pull',
        code: 'BEHIND',
        message: `${state.behind} commit(s) behind origin/${req} (stale checkout)`,
        remedy: `git pull --ff-only origin ${req}`,
      });
    } else if (state.ahead > 0) {
      verdict.warnings.push({
        code: 'AHEAD',
        message: `${state.ahead} local commit(s) not yet on origin/${req}. Review them before authorizing a release push.`,
      });
    }
  }

  // --- Working tree --------------------------------------------------------
  if (state.dirty) {
    if (allowStash && mode !== 'instruct') {
      // Stash must run before any checkout/pull; unshift to the front.
      verdict.actions.unshift({
        do: 'stash',
        code: 'DIRTY',
        message: 'stashing uncommitted changes to unblock (recover with: git stash pop)',
      });
    } else {
      verdict.warnings.push({
        code: 'DIRTY',
        message: 'uncommitted changes present — the release commits only its own files, so these are left untouched',
      });
    }
  } else if (state.submoduleDirty) {
    verdict.warnings.push({
      code: 'SUBMODULE_DIRTY',
      message: 'submodule pointer(s) modified — left untouched by the release',
    });
  }

  return verdict;
}

/**
 * In mutating modes a safe condition becomes an auto-fix action; in `instruct`
 * mode the very same condition becomes a blocker carrying its remedy. Returns
 * true iff an action was queued.
 */
function emitFixable(verdict, mode, cond) {
  if (mode === 'instruct') {
    verdict.blockers.push({ code: cond.code, message: cond.message, remedy: cond.remedy });
    return false;
  }
  verdict.actions.push({ do: cond.do, code: cond.code, message: cond.message });
  return true;
}

/**
 * Detect a half-finished git operation by probing marker files in the git dir.
 * @param {string} gitDir absolute path to the repo's .git directory
 * @returns {?string}
 */
function detectInProgress(gitDir) {
  if (!gitDir) return null;
  const has = (p) => {
    try { return fs.existsSync(path.join(gitDir, p)); } catch { return false; }
  };
  if (has('rebase-merge') || has('rebase-apply')) return 'rebase';
  if (has('MERGE_HEAD')) return 'merge';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  if (has('BISECT_LOG')) return 'bisect';
  return null;
}

/**
 * Collect a {@link GitState} snapshot for a repo.
 *
 * @param {string} repoPath
 * @param {string} requiredBranch
 * @param {(args:string[], opts?:{})=>{code:number,stdout:string,stderr:string}} run
 *        Injected git runner — `run(['status','--porcelain'])`. Must NOT throw
 *        on non-zero exit; return the code instead.
 * @returns {GitState}
 */
function gatherGitState(repoPath, requiredBranch, run) {
  const isRepo = run(['rev-parse', '--is-inside-work-tree']).stdout.trim() === 'true';
  if (!isRepo) return { isRepo: false };

  // Best-effort fetch so ahead/behind reflect reality; offline is tolerated.
  run(['fetch', 'origin', requiredBranch]);

  const branch = run(['branch', '--show-current']).stdout.trim();
  const detached = branch === '';
  const headShort = run(['rev-parse', '--short', 'HEAD']).stdout.trim();

  const remoteRef = `origin/${requiredBranch}`;
  const remoteTracks = run(['rev-parse', '--verify', '--quiet', remoteRef]).code === 0;

  let ahead = 0;
  let behind = 0;
  let headOnRemote = false;
  if (remoteTracks) {
    ahead = toInt(run(['rev-list', '--count', `${remoteRef}..HEAD`]).stdout);
    behind = toInt(run(['rev-list', '--count', `HEAD..${remoteRef}`]).stdout);
    headOnRemote = run(['merge-base', '--is-ancestor', 'HEAD', remoteRef]).code === 0;
  }

  // Tracked-file dirtiness, submodules excluded (a monorepo with a
  // deliberately-pinned-but-dirty submodule must not read as "dirty tree").
  const dirty =
    run(['diff', '--quiet', '--ignore-submodules=all']).code !== 0 ||
    run(['diff', '--cached', '--quiet', '--ignore-submodules=all']).code !== 0;
  // Dirtiness that only appears once submodules are counted ⇒ submodule-only.
  const anyDirty =
    run(['diff', '--quiet', '--ignore-submodules=none']).code !== 0 ||
    run(['diff', '--cached', '--quiet', '--ignore-submodules=none']).code !== 0;
  const submoduleDirty = anyDirty && !dirty;

  const gitDir = run(['rev-parse', '--absolute-git-dir']).stdout.trim();
  const inProgress = detectInProgress(gitDir);

  return {
    isRepo: true,
    branch,
    detached,
    headShort,
    remoteTracks,
    ahead,
    behind,
    headOnRemote,
    dirty,
    submoduleDirty,
    inProgress,
  };
}

function toInt(s) {
  const n = parseInt(String(s).trim(), 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Gather → analyze → auto-fix → repeat until the repo is release-ready or a
 * blocker is hit. Throws on blockers (aggregated, with remedies).
 *
 * @param {Object} o
 * @param {string} o.repoPath
 * @param {string} o.repoName            human label for messages
 * @param {string} [o.requiredBranch='main']
 * @param {('aggressive'|'safe'|'instruct')} [o.mode='aggressive']
 * @param {boolean} [o.allowStash=false]  auto-stash a dirty tree (docs repo only)
 * @param {(args:string[], opts?:{})=>{code:number,stdout:string,stderr:string}} o.run
 * @param {(msg:string, color?:string)=>void} [o.log]
 * @returns {Promise<void>}
 */
async function runGitPreflight(o) {
  const requiredBranch = o.requiredBranch || 'main';
  const mode = o.mode || 'aggressive';
  const allowStash = !!o.allowStash;
  const run = o.run;
  const log = o.log || (() => {});
  const MAX_PASSES = 4;

  log(`\n🔍 Git preflight: ${o.repoName} (must be on '${requiredBranch}', in sync)...`, 'cyan');

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const state = gatherGitState(o.repoPath, requiredBranch, run);
    const { blockers, actions, warnings } = analyzeGitState(state, {
      requiredBranch,
      mode,
      allowStash,
    });

    for (const w of warnings) log(`  ⚠️  ${o.repoName}: ${w.message}`, 'yellow');

    if (blockers.length > 0) {
      const detail = blockers
        .map((b) => `  • ${o.repoName}: ${b.message}\n      fix: ${b.remedy}`)
        .join('\n');
      throw new Error(`Git preflight blocked for ${o.repoName}:\n${detail}`);
    }

    if (actions.length === 0) {
      log(`  ✅ ${o.repoName}: on ${requiredBranch}, clean and in sync with origin`, 'green');
      return;
    }

    for (const action of actions) {
      applyGitAction(run, requiredBranch, action, o.repoName, log);
    }
    // loop re-gathers to confirm the fix and catch any newly-revealed state
    // (e.g. detached → checkout main reveals `behind` → fast-forward).
  }

  throw new Error(
    `Git preflight for ${o.repoName} did not converge after ${MAX_PASSES} auto-fix passes — resolve manually.`
  );
}

/**
 * Execute one auto-fix action. A git failure here is upgraded to a thrown
 * blocker with actionable text rather than left to fail silently later.
 */
function applyGitAction(run, requiredBranch, action, repoName, log) {
  if (action.do === 'stash') {
    log(`  🔧 ${repoName}: ${action.message}`, 'yellow');
    const r = run(['stash', 'push', '-m', 'sas-release-preflight-autostash']);
    if (r.code !== 0) {
      throw new Error(`${repoName}: git stash failed — ${r.stderr.trim() || 'unknown error'}`);
    }
    return;
  }
  if (action.do === 'checkout') {
    log(`  🔧 ${repoName}: ${action.message} → git checkout ${requiredBranch}`, 'yellow');
    const r = run(['checkout', requiredBranch]);
    if (r.code !== 0) {
      throw new Error(
        `${repoName}: git checkout ${requiredBranch} failed — ${r.stderr.trim() || 'unknown error'}`
      );
    }
    return;
  }
  if (action.do === 'ff-pull') {
    log(`  🔧 ${repoName}: ${action.message} → git pull --ff-only origin ${requiredBranch}`, 'yellow');
    const r = run(['pull', '--ff-only', 'origin', requiredBranch]);
    if (r.code !== 0) {
      throw new Error(
        `${repoName}: git pull --ff-only origin ${requiredBranch} failed — ${r.stderr.trim() || 'unknown error'}. ` +
        `If the branch has diverged, run 'git pull --rebase origin ${requiredBranch}' and resolve conflicts before re-running.`
      );
    }
    return;
  }
  throw new Error(`${repoName}: unknown git preflight action '${action.do}'`);
}

module.exports = {
  analyzeGitState,
  gatherGitState,
  runGitPreflight,
  applyGitAction,
  detectInProgress,
};

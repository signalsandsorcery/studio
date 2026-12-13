/**
 * HostProjectFollower — embedded-only, renders nothing.
 *
 * Makes the embed track the DESKTOP APP's bound project: on the first
 * context (and every host-side project switch) it navigates to that
 * project's player page, creating the cloud row first if the project was
 * never pushed. All decision logic is pure (lib/projectFollow.ts) — this
 * component only executes the single action that falls out.
 */
import { useEffect, useRef, useState } from 'react';
import { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';

import { useEnsureProject, useProjects } from '../api';
import { hostProjectStore } from '../embed';
import {
  INITIAL_FOLLOW_STATE,
  afterEnsureSuccess,
  nextFollowAction,
  type FollowState,
} from '../lib/projectFollow';

export function HostProjectFollower(): null {
  const context = useSyncExternalStore(
    hostProjectStore.subscribe,
    hostProjectStore.getSnapshot
  );
  const projectsQuery = useProjects();
  const { ensure, isPending } = useEnsureProject();
  const navigate = useNavigate();
  const [state, setState] = useState<FollowState>(INITIAL_FOLLOW_STATE);
  // The ensure callback fires long after the dispatching render — read the
  // then-current state, not the closure's stale copy.
  const stateRef = useRef<FollowState>(state);
  stateRef.current = state;

  const projects = projectsQuery.data?.projects ?? null;

  useEffect(() => {
    const action = nextFollowAction({ state, context, projects, ensurePending: isPending });
    if (action.kind === 'none') return;
    setState(action.state);
    if (action.kind === 'navigate') {
      // replace: the embed's boot at '/' (or the previous project) should
      // not linger in history behind an automatic navigation.
      navigate(`/p/${action.projectId}`, { replace: true });
      return;
    }
    ensure({ documentId: action.documentId, title: action.title }, (row) => {
      const result = afterEnsureSuccess(
        stateRef.current,
        action.documentId,
        hostProjectStore.getSnapshot()?.documentId ?? null
      );
      setState(result.state);
      if (result.navigate) navigate(`/p/${row.project_id}`, { replace: true });
    });
  }, [state, context, projects, isPending, ensure, navigate]);

  return null;
}

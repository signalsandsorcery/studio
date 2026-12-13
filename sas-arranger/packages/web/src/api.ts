/**
 * Gateway API client + TanStack Query hooks.
 *
 * Auth: Clerk session tokens minted via the 'sas-api' JWT template. The
 * gateway verifies the aud claim against its CLERK_AUDIENCE setting — in
 * production that's the desktop app's OAuth client id, so the template's
 * claims must be {"aud": "<CLERK_AUDIENCE value>"} (NOT the template's own
 * name). If the template is missing we fall back to the default session
 * token (which carries no aud and is rejected) and surface the 401 with a
 * pointed hint.
 */
import { useAuth } from '@clerk/clerk-react';
import { useMemo, useRef } from 'react';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import { CONTRACT_VERSION } from '@signalsandsorcery/arranger-contract';
import type {
  ArrangementDoc,
  ContractInfo,
  CreateDraftResponse,
  DraftDetail,
  DraftDocResponse,
  Op,
  OpsResponse,
  ProjectHead,
  PeaksDoc,
  ProjectDetail,
  ProjectsResponse,
  ProjectSummary,
  SharedMix,
  ShareInfo,
  ShareResponse,
  ThemeBrief,
  ThemeBriefEntry,
} from '@signalsandsorcery/arranger-contract';

import { CLERK_JWT_TEMPLATE, GATEWAY_URL } from './config';
import { attributionHeaders, type Attribution } from './lib/attribution';
import { GatewayError, parsedDetail, readableDetail } from './lib/gatewayError';
import { SyncHttpError, type SyncTransport } from './lib/syncSession';
import { IS_EMBEDDED, hostBridge } from './embed';
import type { DuelDetail, DuelSession, DuelVary, DuelWinner } from './lib/duel';
import type { FeedbackCarry } from './lib/feedbackCarryCopy';

export { GatewayError } from './lib/gatewayError';

/** The gateway session token (host-supplied when embedded in the desktop). */
function useGatewayToken(): () => Promise<string> {
  const { getToken } = useAuth();
  return async (): Promise<string> => {
    let token: string | null = null;
    if (IS_EMBEDDED) {
      // Desktop embed: the host app supplies its own gateway token — no
      // ClerkJS session exists in this frame at all.
      token = await hostBridge.getToken();
      if (!token) throw new GatewayError(401, 'Waiting for the app session (sign in from the app)');
    } else {
      try {
        token = await getToken({ template: CLERK_JWT_TEMPLATE });
      } catch {
        token = await getToken();
      }
    }
    if (!token) throw new GatewayError(401, 'Not signed in');
    return token;
  };
}

/**
 * Who is calling (S-199): every gateway call says "web" and the kind of
 * device, so the drafts it makes read "iPhone · 14:02" in the versions and
 * "3 changes from your iPhone" on the desktop.
 */
const ATTRIBUTION = attributionHeaders();

/** An authenticated raw fetch (callers read the status themselves: 304s, CAS 409s). */
function useGatewayFetch(): (path: string, init?: RequestInit) => Promise<Response> {
  const token = useGatewayToken();
  return async (path: string, init?: RequestInit): Promise<Response> =>
    fetch(`${GATEWAY_URL}${path}`, {
      ...init,
      headers: {
        ...ATTRIBUTION,
        ...(init?.headers ?? {}),
        Authorization: `Bearer ${await token()}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
}

function useGatewayRequest(): <T>(path: string, init?: RequestInit) => Promise<T> {
  const gatewayToken = useGatewayToken();
  return async <T>(path: string, init?: RequestInit): Promise<T> => {
    const token = await gatewayToken();
    const response = await fetch(`${GATEWAY_URL}${path}`, {
      ...init,
      headers: {
        ...ATTRIBUTION,
        ...(init?.headers ?? {}),
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    if (!response.ok) {
      const text = await response.text();
      let error: GatewayError;
      if (response.status === 401) {
        if (IS_EMBEDDED) {
          // Stale/revoked host token — drop it so the query retry (and every
          // later call) re-requests a fresh one from the app.
          hostBridge.invalidate();
          error = new GatewayError(
            401,
            'The app session was rejected by the gateway (401) — refreshing it. ' +
              'If this persists, sign out and back in from the app.'
          );
        } else {
          error = new GatewayError(
            401,
            "Gateway rejected the session token (401). If you're signed in, the Clerk " +
              `instance either lacks the '${CLERK_JWT_TEMPLATE}' JWT template or its ` +
              'aud claim does not match the gateway\'s CLERK_AUDIENCE. Gateway said: ' +
              text.slice(0, 200)
          );
        }
      } else {
        error = new GatewayError(response.status, readableDetail(text), parsedDetail(text));
      }
      // Keep the raw failure visible in devtools — the UI shows a condensed
      // message and query retries can otherwise mask what actually happened.
      console.error(`[arranger] ${init?.method ?? 'GET'} ${path} → ${response.status}`, text);
      throw error;
    }
    return (await response.json()) as T;
  };
}

export function useProjects(): UseQueryResult<ProjectsResponse> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['projects'],
    queryFn: () => request<ProjectsResponse>('/v1/arranger/projects'),
  });
}

/**
 * Get-or-create the cloud row for a desktop document_id (embed follow flow:
 * the app is bound to a project that was never pushed). Idempotent on the
 * gateway; deliberately NOT retried (mutation default) — projectFollow.ts
 * guarantees at most one attempt per documentId per session, so a 429 at
 * the tier's project limit or a network failure never loops.
 */
export function useEnsureProject(): {
  ensure: (
    input: { documentId: string; title: string | null },
    onSuccess: (row: ProjectSummary) => void
  ) => void;
  isPending: boolean;
} {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (input: { documentId: string; title: string | null }) =>
      request<ProjectSummary>('/v1/arranger/projects', {
        method: 'POST',
        body: JSON.stringify({
          document_id: input.documentId,
          ...(input.title ? { title: input.title } : {}),
        }),
      }),
  });
  return {
    ensure: (input, onSuccess) =>
      mutation.mutate(input, {
        onSuccess: (row) => {
          // The listing is the single source of truth (same rule as the
          // folder mutations) — refetch it so the new row appears there.
          void queryClient.invalidateQueries({ queryKey: ['projects'] });
          onSuccess(row);
        },
      }),
    isPending: mutation.isPending,
  };
}

/**
 * Folder + ordering mutations behind the ProjectsPage drag/drop. Every one
 * settles into a ['projects'] invalidation — the listing is the single source
 * of truth for grouping and order, so no optimistic bookkeeping to unwind.
 */
export function useFolderMutations(): {
  createFolder: (name: string) => void;
  renameFolder: (folderId: string, name: string) => void;
  moveFolder: (folderId: string, position: number) => void;
  deleteFolder: (folderId: string) => void;
  moveProject: (projectId: string, folderId: string | null, position: number) => void;
  isPending: boolean;
  error: Error | null;
} {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
  };
  const create = useMutation({
    mutationFn: (name: string) =>
      request('/v1/arranger/folders', { method: 'POST', body: JSON.stringify({ name }) }),
    onSuccess: refresh,
  });
  const update = useMutation({
    mutationFn: ({ folderId, ...body }: { folderId: string; name?: string; position?: number }) =>
      request(`/v1/arranger/folders/${folderId}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (folderId: string) =>
      request(`/v1/arranger/folders/${folderId}`, { method: 'DELETE' }),
    onSuccess: refresh,
  });
  const move = useMutation({
    mutationFn: ({
      projectId,
      folderId,
      position,
    }: {
      projectId: string;
      folderId: string | null;
      position: number;
    }) =>
      request(`/v1/arranger/projects/${projectId}/location`, {
        method: 'PATCH',
        body: JSON.stringify({ folder_id: folderId, position }),
      }),
    onSuccess: refresh,
  });
  return {
    createFolder: (name) => create.mutate(name),
    renameFolder: (folderId, name) => update.mutate({ folderId, name }),
    moveFolder: (folderId, position) => update.mutate({ folderId, position }),
    deleteFolder: (folderId) => remove.mutate(folderId),
    moveProject: (projectId, folderId, position) =>
      move.mutate({ projectId, folderId, position }),
    isPending:
      create.isPending || update.isPending || remove.isPending || move.isPending,
    error:
      ((create.error ?? update.error ?? remove.error ?? move.error) as Error) ?? null,
  };
}

export interface DeleteProjectResult {
  deleted: boolean;
  project_id: string;
  freed_bytes: number;
  objects_deleted: number;
}

/**
 * Remove a project from the CLOUD only — its bundles, drafts, renders and
 * stored objects. The desktop project on the user's disk is untouched (the
 * gateway has no reach into it); re-running `arranger_push` connects it
 * again as a fresh project. Destructive and irreversible up here, so every
 * caller must gate this behind an explicit confirmation.
 */
export function useDeleteProject(
  /** Called once the purge settles — success OR failure — so the caller can
   *  drop its confirmation modal and let the page surface the outcome. */
  onSettled?: () => void
): {
  deleteProject: (projectId: string) => void;
  isPending: boolean;
  error: Error | null;
} {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (projectId: string) =>
      request<DeleteProjectResult>(`/v1/arranger/projects/${projectId}`, {
        method: 'DELETE',
      }),
    onSuccess: (_data, projectId) => {
      queryClient.removeQueries({ queryKey: ['project', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onSettled: () => onSettled?.(),
  });
  return {
    deleteProject: (projectId) => mutation.mutate(projectId),
    isPending: mutation.isPending,
    error: (mutation.error as Error) ?? null,
  };
}

export function useProject(projectId: string): UseQueryResult<ProjectDetail> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['project', projectId],
    queryFn: () => request<ProjectDetail>(`/v1/arranger/projects/${projectId}`),
  });
}

/**
 * Theme brief (brain-0.18.0): PUT replaces the project's brief whole (an
 * empty list clears it). Settles into the project query so the board and
 * the "applies to the next draft" copy re-render from the server's copy.
 */
export function useSaveBrief(projectId: string): {
  save: (body: { themes: ThemeBriefEntry[] }) => Promise<ThemeBrief | null>;
  isPending: boolean;
  error: Error | null;
} {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (body: { themes: ThemeBriefEntry[] }) =>
      request<{ brief: ThemeBrief | null }>(`/v1/arranger/projects/${projectId}/brief`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
  return {
    save: (body) => mutation.mutateAsync(body).then((r) => r.brief),
    isPending: mutation.isPending,
    error: (mutation.error as Error) ?? null,
  };
}

/**
 * A draft. `revision` (S-197, B3): anything that changes when the draft's
 * audio may have — the head summary's preview status / master source — so a
 * desktop master or a cloud preview landing on the SAME head is fetched.
 */
export function useDraft(draftId: string | null, revision?: string): UseQueryResult<DraftDetail> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['draft', draftId, revision ?? ''],
    enabled: draftId !== null,
    queryFn: () => request<DraftDetail>(`/v1/arranger/drafts/${draftId}`),
    // Poll while the cloud worker renders (a cloud draft, or a desktop head's preview); stop once terminal.
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      const preview = query.state.data?.preview_status;
      return status === 'queued' || status === 'rendering' || preview === 'queued' || preview === 'rendering' ? 2500 : false;
    },
    // The presigned urls in the response die after an hour, so a phone
    // picking the tab back up needs a refetch to get live ones. Safe to do
    // eagerly: the Player binds <audio src> per draft, not per url, so a
    // refetch never interrupts playback.
    refetchOnWindowFocus: true,
    staleTime: 30_000,
  });
}

export function useCreateDraft(projectId: string): {
  create: (seed?: number, style?: string) => void;
  isPending: boolean;
  lastDraftId: string | null;
  /** The last create failure (e.g. 409 no_sealed_bundle) — null once one succeeds. */
  error: Error | null;
} {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: ({ seed, style }: { seed: number; style?: string }) =>
      request<CreateDraftResponse>(`/v1/arranger/projects/${projectId}/drafts`, {
        method: 'POST',
        body: JSON.stringify({ seed, ...(style ? { style } : {}) }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
  return {
    create: (seed?: number, style?: string) =>
      mutation.mutate({
        seed: seed ?? Math.floor(Math.random() * 1_000_000_000),
        style: style?.trim() ? style.trim().slice(0, 300) : undefined,
      }),
    isPending: mutation.isPending,
    lastDraftId: mutation.data?.draft_id ?? null,
    error: (mutation.error as Error) ?? null,
  };
}

export interface FeedbackDispositions {
  event_count: number;
  dispositions: Record<string, 'lock' | 'keep' | 'reroll'>;
  /** Inherited verdicts (child mixes only); null/absent on a root mix. */
  carry?: FeedbackCarry | null;
}

export function useFeedbackDispositions(
  draftId: string | null
): UseQueryResult<FeedbackDispositions> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['feedback', draftId],
    enabled: draftId !== null,
    queryFn: () =>
      request<FeedbackDispositions>(`/v1/arranger/drafts/${draftId}/feedback`),
  });
}

/** Sender for the offline outbox — posts one draft's batched events. */
export function useFeedbackSender(): (
  draftId: string,
  events: Array<{ block_id: string; verdict: string; tap_time_seconds?: number }>
) => Promise<void> {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  return async (draftId, events) => {
    await request(`/v1/arranger/drafts/${draftId}/feedback`, {
      method: 'POST',
      body: JSON.stringify({ events }),
    });
    void queryClient.invalidateQueries({ queryKey: ['feedback', draftId] });
  };
}

export interface RemixResponse {
  draft_id: string;
  parent_draft_id: string;
  status: string;
  rerolled_blocks: string[];
  locked_blocks: string[];
}

/** Verbal edit: instruction → child draft (worker applies it as matrix ops). */
export function useEditDraft(
  projectId: string,
  onChild: (childDraftId: string) => void
): {
  edit: (draftId: string, instruction: string) => void;
  /** Awaitable variant — the feedback submit needs to know it landed. */
  editAsync: (draftId: string, instruction: string) => Promise<{ draft_id: string }>;
  isPending: boolean;
  error: Error | null;
} {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: ({ draftId, instruction }: { draftId: string; instruction: string }) =>
      request<{ draft_id: string }>(`/v1/arranger/drafts/${draftId}/edit`, {
        method: 'POST',
        body: JSON.stringify({ instruction }),
      }),
    onSuccess: (data) => {
      onChild(data.draft_id);
      void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
  return {
    edit: (draftId, instruction) => mutation.mutate({ draftId, instruction }),
    editAsync: (draftId, instruction) => mutation.mutateAsync({ draftId, instruction }),
    isPending: mutation.isPending,
    error: (mutation.error as Error) ?? null,
  };
}

export function useRemix(
  projectId: string,
  onChild: (childDraftId: string) => void
): { remix: (draftId: string) => void; isPending: boolean } {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (draftId: string) =>
      request<RemixResponse>(`/v1/arranger/drafts/${draftId}/remix`, { method: 'POST' }),
    onSuccess: (data) => {
      onChild(data.draft_id);
      void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
  return { remix: (draftId) => mutation.mutate(draftId), isPending: mutation.isPending };
}

export interface RefreshResponse {
  draft_id: string;
  parent_draft_id: string;
  status: string;
}

/**
 * Carry-forward refresh: re-arrange THIS mix onto the project's latest sync
 * — same arrangement, same seed; only what actually changed in the project
 * (e.g. new mix assets) lands differently. Never a random new mix.
 */
export function useRefreshDraft(
  projectId: string,
  onChild: (childDraftId: string) => void
): { refresh: (draftId: string) => void; isPending: boolean; error: Error | null } {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (draftId: string) =>
      request<RefreshResponse>(`/v1/arranger/drafts/${draftId}/refresh`, { method: 'POST' }),
    onSuccess: (data) => {
      onChild(data.draft_id);
      void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
  return {
    refresh: (draftId) => mutation.mutate(draftId),
    isPending: mutation.isPending,
    error: (mutation.error as Error) ?? null,
  };
}

/**
 * peaks.json downloads via its presigned URL — no auth header. Keyed by the
 * DRAFT id, not the url: the signature rotates on every draft refetch while
 * the bytes are immutable, and a url-keyed query re-downloaded (and
 * repainted the waveform) on each rotation.
 */
export function usePeaks(
  draftId: string | null,
  peaksUrl: string | undefined
): UseQueryResult<PeaksDoc> {
  return useQuery({
    queryKey: ['peaks', draftId],
    enabled: draftId !== null && !!peaksUrl,
    staleTime: Infinity,
    queryFn: async () => {
      const response = await fetch(peaksUrl as string);
      if (!response.ok) throw new GatewayError(response.status, 'peaks fetch failed');
      return (await response.json()) as PeaksDoc;
    },
  });
}

// ---- Section duels ----------------------------------------------------------
//
// Wire shapes live in lib/duel.ts (the reducer is pure and tested there);
// re-exported here so callers have one import for everything gateway-shaped.
export type { DuelDetail, DuelSession, DuelVary, DuelWinner } from './lib/duel';

/**
 * `POST /drafts/{id}/duels` — start (or continue) a section's session with a
 * fresh pair. 202 with the queued DuelDetail; the clip render is seconds, not
 * the minutes a whole draft takes, so no RenderProgress. The 202 is seeded
 * into the `useDuel` cache so the panel shows the pair the instant it exists.
 */
export function useStartDuel(
  onDuel: (duel: DuelDetail) => void,
  onError?: (error: Error) => void
): {
  startDuel: (draftId: string, blockId: string, vary?: DuelVary) => void;
  isPending: boolean;
  error: Error | null;
} {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: ({ draftId, blockId, vary }: { draftId: string; blockId: string; vary?: DuelVary }) =>
      request<DuelDetail>(`/v1/arranger/drafts/${draftId}/duels`, {
        method: 'POST',
        body: JSON.stringify({ block_id: blockId, ...(vary && vary !== 'auto' ? { vary } : {}) }),
      }),
    onSuccess: (duel) => {
      queryClient.setQueryData(['duel', duel.draft_id, duel.duel_id], duel);
      void queryClient.invalidateQueries({ queryKey: ['duel-session', duel.draft_id, duel.block_id] });
      onDuel(duel);
    },
    onError: (error) => onError?.(error as Error),
  });
  return {
    startDuel: (draftId, blockId, vary) => mutation.mutate({ draftId, blockId, vary }),
    isPending: mutation.isPending,
    error: (mutation.error as Error) ?? null,
  };
}

/**
 * `GET /drafts/{id}/duels/{duel_id}` — the pair on screen. Polls while the
 * clips render; same focus/staleness shape as `useDraft` because the clip
 * urls are presigned too (the DuelPanel binds <audio src> per duel, not per
 * url, so a refetch never restarts a clip).
 */
export function useDuel(draftId: string | null, duelId: string | null): UseQueryResult<DuelDetail> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['duel', draftId, duelId],
    enabled: draftId !== null && duelId !== null,
    queryFn: () => request<DuelDetail>(`/v1/arranger/drafts/${draftId}/duels/${duelId}`),
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      return state === 'queued' || state === 'rendering' ? 1500 : false;
    },
    refetchOnWindowFocus: true,
    staleTime: 30_000,
  });
}

export interface DuelSessionResponse {
  session: DuelSession;
  duels: DuelDetail[];
}

/**
 * `GET /drafts/{id}/duels?block_id=` — the folded session for one section,
 * for resuming: after a reload the streak is whatever the server says.
 */
export function useDuelSession(
  draftId: string | null,
  blockId: string | null,
  enabled: boolean = true
): UseQueryResult<DuelSessionResponse> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['duel-session', draftId, blockId],
    enabled: enabled && draftId !== null && blockId !== null,
    queryFn: () =>
      request<DuelSessionResponse>(
        `/v1/arranger/drafts/${draftId}/duels?block_id=${encodeURIComponent(blockId as string)}`
      ),
    refetchOnWindowFocus: true,
    staleTime: 30_000,
  });
}

export interface DuelPickResponse {
  duel: DuelDetail;
  session: DuelSession;
  /** The pair the gateway queued in the same request — null when settled or capped. */
  next: DuelDetail | null;
}

/**
 * `POST /drafts/{id}/duels/{duel_id}/pick` — one verdict. A plain async fn
 * (like `useFeedbackSender`): the caller's reducer owns the in-flight state.
 * The queued `next` is seeded into the `useDuel` cache like a start.
 */
export function useDuelPick(): (
  draftId: string,
  duelId: string,
  winner: DuelWinner,
  vary?: DuelVary
) => Promise<DuelPickResponse> {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  return async (draftId, duelId, winner, vary) => {
    // The pick queues the NEXT pair server-side — the vary override for it
    // rides along; 'auto' (the server default) is simply not sent.
    const result = await request<DuelPickResponse>(
      `/v1/arranger/drafts/${draftId}/duels/${duelId}/pick`,
      { method: 'POST', body: JSON.stringify({ winner, ...(vary && vary !== 'auto' ? { vary } : {}) }) }
    );
    queryClient.setQueryData(['duel', draftId, duelId], result.duel);
    if (result.next) queryClient.setQueryData(['duel', draftId, result.next.duel_id], result.next);
    // A pick is data — the project's priors readback is stale now.
    void queryClient.invalidateQueries({ queryKey: ['duel-priors'] });
    queryClient.setQueryData(
      ['duel-session', draftId, result.duel.block_id],
      (prev: DuelSessionResponse | undefined): DuelSessionResponse => ({
        session: result.session,
        duels: prev?.duels ?? [],
      })
    );
    return result;
  };
}

export interface ApplyDuelsResponse {
  draft_id: string;
  parent_draft_id: string;
  status: string;
  applied: Array<{ block_id: string; section_handle: string }>;
}

/**
 * `POST /drafts/{id}/duels/apply` — every standing winner on this draft
 * becomes ONE child mix (drafts are immutable after render; a win only
 * becomes audio you can keep on Apply). Same shape as `useRemix`: the child
 * is selected by the caller and lands in the project list on refetch.
 */
export function useApplyDuels(
  projectId: string,
  onChild: (childDraftId: string) => void
): { applyDuels: (draftId: string) => void; isPending: boolean; error: Error | null } {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (draftId: string) =>
      request<ApplyDuelsResponse>(`/v1/arranger/drafts/${draftId}/duels/apply`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: (data) => {
      onChild(data.draft_id);
      void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
  });
  return {
    applyDuels: (draftId) => mutation.mutate(draftId),
    isPending: mutation.isPending,
    error: (mutation.error as Error) ?? null,
  };
}

/** `GET /projects/{id}/duel-priors` — what the duel log adds up to (P3 readback). */
export interface DuelPriorsHighlight {
  family: string;
  context: string;
  best: string;
  s: number;
  n: number;
  text: string;
}

export interface DuelPriorsResponse {
  project_id: string;
  n_events: number;
  priors: Record<string, unknown> | null;
  sections: Record<
    string,
    { duels: number; streak: number; settled: boolean; champion_hash: string | null; last_at: string | null }
  >;
  highlights: DuelPriorsHighlight[];
}

export function useDuelPriors(projectId: string): UseQueryResult<DuelPriorsResponse> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['duel-priors', projectId],
    enabled: projectId.length > 0,
    queryFn: () => request<DuelPriorsResponse>(`/v1/arranger/projects/${projectId}/duel-priors`),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

// ---------------------------------------------------------------------------
// Desktop arrangements: the Local Arranger's cloud replica (S-064 sync API)
// ---------------------------------------------------------------------------

/** The contract version the gateway's engine runs (sync pauses on a mismatch). */
export function useContractInfo(): UseQueryResult<ContractInfo> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['arranger-contract'],
    queryFn: () => request<ContractInfo>('/v1/arranger/contract'),
    staleTime: 10 * 60_000,
  });
}

export { HEAD_POLL_HIDDEN_MS, HEAD_POLL_VISIBLE_MS, headPollMs } from './lib/headPoll';

/**
 * The project's lineages and their heads — the cheap poll. It sends the last
 * ETag as If-None-Match, so an unchanged project answers 304 and costs
 * nothing; the cached answer stays. `pollMs` may follow the page's
 * visibility (`headPollMs`): it then keeps polling, slowly, while hidden.
 */
export function useProjectHead(projectId: string, opts: { pollMs?: number | (() => number) } = {}): UseQueryResult<ProjectHead> {
  const gatewayFetch = useGatewayFetch();
  const queryClient = useQueryClient();
  const etag = useRef<string | null>(null);
  return useQuery({
    queryKey: ['project-head', projectId],
    enabled: projectId !== '',
    queryFn: async (): Promise<ProjectHead> => {
      const cached = queryClient.getQueryData<ProjectHead>(['project-head', projectId]);
      const response = await gatewayFetch(`/v1/arranger/projects/${projectId}/head`, {
        headers: cached && etag.current ? { 'If-None-Match': etag.current } : {},
      });
      if (response.status === 304 && cached) return cached;
      const text = await response.text();
      if (!response.ok) throw new GatewayError(response.status, readableDetail(text), parsedDetail(text));
      etag.current = response.headers.get('ETag');
      return JSON.parse(text) as ProjectHead;
    },
    refetchInterval: typeof opts.pollMs === 'function' ? opts.pollMs : (opts.pollMs ?? 15_000),
    refetchIntervalInBackground: typeof opts.pollMs === 'function',
    refetchOnWindowFocus: true,
  });
}

/** A desktop draft's ArrangementDoc (immutable per draft id). */
export function useDraftDoc(draftId: string | null): UseQueryResult<DraftDocResponse> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['draft-doc', draftId],
    enabled: draftId !== null,
    queryFn: () => request<DraftDocResponse>(`/v1/arranger/drafts/${draftId}/doc`),
    staleTime: Infinity,
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The stems of a head, presigned (S-198): WAVs, and the compressed web copies with their exact frame counts. */
export interface StemUrlsResponse {
  urls: Record<string, string>;
  expires_in_seconds: number;
  sidecars?: { format: string; urls: Record<string, string>; frames: Record<string, number>; sample_rates?: Record<string, number>; pending?: string[] } | null;
}

/**
 * The head's stems for live playback on the web (S-198). Refreshed before the
 * presigned urls expire; sidecars still being made come in on a later fetch.
 */
export function useStemUrls(draftId: string | null, enabled: boolean): UseQueryResult<StemUrlsResponse> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['stem-urls', draftId],
    enabled: enabled && draftId !== null,
    queryFn: () => request<StemUrlsResponse>(`/v1/arranger/drafts/${draftId}/stem-urls`, { method: 'POST', body: JSON.stringify({}) }),
    staleTime: 5 * 60_000,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      if ((data.sidecars?.pending?.length ?? 0) > 0) return 15_000;
      return Math.max(60_000, data.expires_in_seconds * 800);
    },
    retry: 1,
  });
}

/**
 * Render the server preview of a desktop head NOW (S-198): so edits made on
 * the web can be heard without waiting for the quiet period. 202 queued /
 * 200 nothing to do; 429 = today's renders are used up. The draft refetches
 * (and polls while it renders).
 */
export function useRequestPreview(): { request: (draftId: string) => Promise<void>; isPending: boolean; error: Error | null } {
  const gatewayFetch = useGatewayFetch();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (draftId: string) => {
      const response = await gatewayFetch(`/v1/arranger/drafts/${draftId}/preview`, { method: 'POST' });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(response.status === 429 ? 'Today’s cloud renders are used up — try again tomorrow, or listen on the desktop.' : readableDetail(text));
      }
    },
    onSettled: (_result, _error, draftId) => queryClient.invalidateQueries({ queryKey: ['draft', draftId] }),
  });
  return { request: (draftId: string) => mutation.mutateAsync(draftId), isPending: mutation.isPending, error: mutation.error };
}

/** The sync session's wire: CAS op pushes and head reads, errors kept structured. */
export function useSyncTransport(): SyncTransport {
  const gatewayFetch = useGatewayFetch();
  const request = useGatewayRequest();
  return useMemo(
    (): SyncTransport => ({
      async postOps(draftId: string, ops: Op[], contractVersion: string): Promise<OpsResponse> {
        let response: Response;
        try {
          response = await gatewayFetch(`/v1/arranger/drafts/${draftId}/ops`, {
            method: 'POST',
            body: JSON.stringify({ ops, contract_version: contractVersion }),
          });
        } catch (error) {
          throw new SyncHttpError(0, null, error instanceof Error ? error.message : 'network error');
        }
        const text = await response.text();
        if (!response.ok) throw new SyncHttpError(response.status, parsedDetail(text), readableDetail(text));
        return JSON.parse(text) as OpsResponse;
      },
      getDoc: (draftId: string) => request<DraftDocResponse>(`/v1/arranger/drafts/${draftId}/doc`),
      sha256: sha256Hex,
      // Another device's ops since our head (S-197): undo on this device skips the fields they changed;
      // the batches say who made them (S-199) when the gateway attributes them.
      opsSince: (draftId: string, ancestorId: string) =>
        request<{ ops: Op[]; batches?: Array<{ draft_id: string } & Attribution> }>(`/v1/arranger/drafts/${draftId}/ops-since/${ancestorId}`),
    }),
    // The token getters are stable per render tree; the transport can be too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
}

// ---------------------------------------------------------------------------
// Share links (J18): opt-in, per desktop arrangement, revocable
// ---------------------------------------------------------------------------

/**
 * The arrangement's share link, if one exists. `supported: false` while the
 * gateway has no share endpoint yet (any refusal) — the page then offers the
 * signed-in deep link instead.
 */
export function useShare(arrangementId: string): UseQueryResult<{ supported: boolean; share: ShareInfo | null }> {
  const gatewayFetch = useGatewayFetch();
  return useQuery({
    queryKey: ['share', arrangementId],
    enabled: arrangementId !== '',
    retry: false,
    queryFn: async () => {
      const response = await gatewayFetch(`/v1/arranger/arrangements/${arrangementId}/share`);
      if (!response.ok) return { supported: false, share: null };
      return { supported: true, share: ((await response.json()) as ShareResponse).share };
    },
  });
}

export function useShareMutations(arrangementId: string): {
  create: (rotate?: boolean) => Promise<ShareInfo | null>;
  revoke: () => Promise<void>;
  isPending: boolean;
  error: Error | null;
} {
  const request = useGatewayRequest();
  const gatewayFetch = useGatewayFetch();
  const queryClient = useQueryClient();
  const settle = (): void => void queryClient.invalidateQueries({ queryKey: ['share', arrangementId] });
  const create = useMutation({
    mutationFn: (rotate: boolean) =>
      request<ShareResponse>(`/v1/arranger/arrangements/${arrangementId}/share${rotate ? '?rotate=true' : ''}`, { method: 'POST' }),
    onSettled: settle,
  });
  const revoke = useMutation({
    mutationFn: async () => {
      const response = await gatewayFetch(`/v1/arranger/arrangements/${arrangementId}/share`, { method: 'DELETE' });
      if (!response.ok && response.status !== 404) {
        const text = await response.text();
        throw new GatewayError(response.status, readableDetail(text), parsedDetail(text));
      }
    },
    onSettled: settle,
  });
  return {
    create: (rotate = false) => create.mutateAsync(rotate).then((r) => r.share),
    revoke: () => revoke.mutateAsync(),
    isPending: create.isPending || revoke.isPending,
    error: ((create.error ?? revoke.error) as Error) ?? null,
  };
}

/** A shared mix, for anyone holding the link (no sign-in). */
export function usePublicShare(token: string): UseQueryResult<SharedMix> {
  return useQuery({
    queryKey: ['public-share', token],
    enabled: token !== '',
    retry: false,
    // Its audio url is presigned and expires: refetch when the tab comes back.
    refetchOnWindowFocus: true,
    staleTime: 30_000,
    queryFn: async () => {
      const response = await fetch(`${GATEWAY_URL}/v1/arranger/share/${encodeURIComponent(token)}`);
      const text = await response.text();
      if (!response.ok) throw new GatewayError(response.status, readableDetail(text), parsedDetail(text));
      return JSON.parse(text) as SharedMix;
    },
  });
}

// ---------------------------------------------------------------------------
// One history (S-199): versions, device snapshots
// ---------------------------------------------------------------------------

/** One version of the lineage: a device's burst of edits (the gateway coalesces by device and a quiet gap). */
export interface ArrangementVersion extends Attribution {
  /** The draft to restore (the state after the burst). */
  draft_id: string;
  first_draft_id: string;
  count: number;
  started_at: string;
  ended_at: string;
  /** "Mac · 14:02", in this browser's time zone. */
  label: string;
}

export interface ArrangementVersions {
  arrangement_id: string;
  head_draft_id: string | null;
  tz: string;
  versions: ArrangementVersion[];
}

const timeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

/** The lineage's history, newest first (GET …/versions in this browser's zone); refetched when the head moves. */
export function useArrangementVersions(arrangementId: string, headDraftId: string | null, enabled: boolean): UseQueryResult<ArrangementVersions> {
  const request = useGatewayRequest();
  return useQuery({
    queryKey: ['arrangement-versions', arrangementId, headDraftId],
    enabled: enabled && arrangementId !== '',
    queryFn: () => {
      const tz = timeZone();
      return request<ArrangementVersions>(`/v1/arranger/arrangements/${arrangementId}/versions${tz ? `?tz=${encodeURIComponent(tz)}` : ''}`);
    },
    staleTime: 30_000,
  });
}

/** A draft's doc, fetched once (immutable per id): a version to restore. */
export function useFetchDraftDoc(): (draftId: string) => Promise<DraftDocResponse> {
  const request = useGatewayRequest();
  const queryClient = useQueryClient();
  return (draftId: string) =>
    queryClient.fetchQuery({ queryKey: ['draft-doc', draftId], queryFn: () => request<DraftDocResponse>(`/v1/arranger/drafts/${draftId}/doc`), staleTime: Infinity });
}

/**
 * Keep this device's document as a proposal on the lineage (POST …/snapshot):
 * the never-a-dead-end path, before a diverged session adopts the head.
 * Errors keep their status (the session adopts anyway on a refusal, retries
 * when offline).
 */
export function useSnapshotPoster(): (arrangementId: string, doc: ArrangementDoc) => Promise<unknown> {
  const gatewayFetch = useGatewayFetch();
  return async (arrangementId: string, doc: ArrangementDoc) => {
    let response: Response;
    try {
      response = await gatewayFetch(`/v1/arranger/arrangements/${arrangementId}/snapshot`, {
        method: 'POST',
        body: JSON.stringify({ doc, contract_version: CONTRACT_VERSION }),
      });
    } catch (error) {
      throw new SyncHttpError(0, null, error instanceof Error ? error.message : 'network error');
    }
    const text = await response.text();
    if (!response.ok) throw new SyncHttpError(response.status, parsedDetail(text), readableDetail(text));
    return JSON.parse(text) as unknown;
  };
}

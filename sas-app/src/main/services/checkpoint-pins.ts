/**
 * Checkpoint pins (chat-to-DAW M0, S-392 addendum): a checkpoint something still depends on is exempt from the
 * history TTL prune (`checkpoint-service.ts` `pruneExpired`).
 *
 * Owners register a provider that answers "which checkpoint ids (`checkpoints.id`) do you pin in this project?":
 * the RunRecorder (a run's pinned checkpoints) and, once it lands, the goal ledger (`goals.pinned_checkpoint_ids`,
 * written by `goal_park`). The prune asks every provider per project; the union is exempt.
 *
 * Fail safe: if any provider throws for a project, NONE of that project's expired checkpoints is removed on that pass
 * (a pin we could not read is treated as a pin). The next prune tries again.
 */

/** Answers the checkpoint ids this owner pins in one project. */
export type PinnedCheckpointProvider = (projectId: string) => readonly string[];

const providers = new Map<string, PinnedCheckpointProvider>();

/**
 * Register (or replace) the provider for an owner (`'runs'`, `'goals'`, …). Returns an unregister function that only
 * removes this exact provider.
 */
export function registerPinnedCheckpointProvider(owner: string, provider: PinnedCheckpointProvider): () => void {
  providers.set(owner, provider);
  return () => {
    if (providers.get(owner) === provider) providers.delete(owner);
  };
}

export function pinnedCheckpointOwners(): string[] {
  return [...providers.keys()].sort();
}

/**
 * Every checkpoint id pinned in a project (the union over providers), or `null` when a provider failed — the caller
 * must then treat every checkpoint of the project as pinned.
 */
export function pinnedCheckpointIds(projectId: string): ReadonlySet<string> | null {
  const pinned = new Set<string>();
  for (const [owner, provider] of providers) {
    try {
      for (const id of provider(projectId)) {
        if (typeof id === 'string' && id !== '') pinned.add(id);
      }
    } catch (err: unknown) {
      console.warn(
        `[CheckpointPins] provider '${owner}' failed for ${projectId}; keeping every checkpoint of the project this pass:`,
        err instanceof Error ? err.message : String(err)
      );
      return null;
    }
  }
  return pinned;
}

/** Test seam. */
export function _resetPinnedCheckpointProvidersForTests(): void {
  providers.clear();
}

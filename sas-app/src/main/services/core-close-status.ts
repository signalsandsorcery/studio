import type { CoreLastClose } from './core-project-session';

type Result = 'saved' | 'unsaved' | 'unknown' | 'acknowledged';
type Attempt = Readonly<{
  attempt: number;
  ownerGeneration: number;
  projectUuid: string;
  state: 'pending' | Result;
  warningCount?: number;
}>;

// Process-local observations only. No project, database or engine access on a status read.
let sequence = 0;
let generation = 0;
let latest: Attempt | undefined;
let unsaved: CoreLastClose | null = null;

export function noteProjectAdopted(): void { generation++; }

export function beginCloseAttempt(projectUuid: string): (state: Result, warningCount?: number) => void {
  const pending: Attempt = { attempt: ++sequence, ownerGeneration: generation, projectUuid, state: 'pending' };
  latest = pending;
  return (state, warningCount = 0) => {
    if (latest !== pending) return;
    latest = { ...pending, state, ...(warningCount ? { warningCount } : {}) };
  };
}

export function rememberUnsavedClose(value: CoreLastClose): void { unsaved = { ...value }; }
export function readUnsavedClose(): CoreLastClose | null { return unsaved ? { ...unsaved } : null; }

export function closeStatusFields(): { lastClose?: CoreLastClose | null; latestCloseAttempt?: Attempt } {
  if (!latest && !unsaved) return {};
  return { lastClose: readUnsavedClose(), ...(latest ? { latestCloseAttempt: { ...latest } } : {}) };
}

export function resetCloseStatus(): void {
  latest = undefined;
  unsaved = null;
  sequence = generation = 0;
}

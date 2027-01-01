import type { SetAsideList, SetAsideRestored } from './set-aside';

/** What a tool answers. */
export interface ToolAnswer<Changes = Record<string, unknown>> {
  success: boolean;
  message?: string;
  error?: string;
  changes?: Changes;
  [more: string]: unknown;
}

/** What the window gets for a tool it runs: the word that the tool ran, around the tool's own answer. */
export interface ToolRun {
  success: boolean;
  result?: ToolAnswer;
  error?: string;
}

/** A job, as `get_job_status` tells it. */
export type JobAnswer = {
  id: string;
  operation: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress?: number;
  progressMessage?: string;
  startedAt: string;
  completedAt?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  dependsOn?: string[];
  terminalNextSteps?: unknown[];
  remediation?: unknown;
};

/**
 * What the tools the window reads put into `changes`. The tool is checked against it where it answers, and the window
 * where it reads. A tool that is not here is read with a look at each value.
 */
export type ToolChanges = {
  project_set_aside_list: SetAsideList;
  project_set_aside_restore: SetAsideRestored;
  get_job_status: JobAnswer;
  /** `result`: what the job's own tool answered. */
  wait_for_job: JobAnswer & { result?: unknown; stillWaiting?: true; elapsedMs: number };
};

export type ChangesOf<Name extends string> = Name extends keyof ToolChanges ? ToolChanges[Name] : Record<string, unknown>;

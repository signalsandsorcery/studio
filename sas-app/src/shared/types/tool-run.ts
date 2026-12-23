/** What a tool answers. */
export interface ToolAnswer {
  success: boolean;
  message?: string;
  error?: string;
  changes?: Record<string, unknown>;
  [more: string]: unknown;
}

/** What the window gets for a tool it runs: the word that the tool ran, around the tool's own answer. */
export interface ToolRun {
  success: boolean;
  result?: ToolAnswer;
  error?: string;
}

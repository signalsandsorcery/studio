/** The tool port (MCP) of this copy of the app: open, taken by another program on this computer, or not open. */
export type ToolPortStatus =
  | { state: 'open'; port: number }
  /** `byStudio`: the program that has it is another copy of this app. */
  | { state: 'taken'; port: number; byStudio: boolean }
  | { state: 'closed' };

/** Where the tool port is unless the app was started with another one. */
export const DEFAULT_TOOL_PORT = 19100;

/** The port to give an assistant: the one that this app has or wanted. */
export const toolPortOf = (s: ToolPortStatus | null | undefined): number => (s && s.state !== 'closed' ? s.port : DEFAULT_TOOL_PORT);

/** What the user reads when the port is taken; null otherwise. */
export function toolPortNotice(s: ToolPortStatus | null | undefined): string | null {
  if (s?.state !== 'taken') return null;
  return s.byStudio
    ? `Another copy of Studio on this computer has the tool port (${s.port}). Assistants set to it work in that one.`
    : `Another program on this computer has the tool port (${s.port}). Assistants set to it cannot reach Studio.`;
}

/**
 * The transitions between the arrangement's scenes by command (tools/lib/song-transition-calls.ts has the words). The work is
 * done by the core handlers (core/core-song-transitions.ts).
 */
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { requireProjectAsync } from './lib/prerequisites';
import { TRANSITION_TOOLS } from './lib/song-transition-calls';

/** The words and inputs that Desktop and Web share, and what an older project answers. */
function shared(name: string): Pick<ToolDefinition, 'description' | 'inputSchema' | 'scope' | 'deferLoading' | 'cli'> & { answer: () => Promise<OperationResult> } {
  const { description, inputSchema, examples } = TRANSITION_TOOLS.find((tool) => tool.name === name)!;
  return {
    description, inputSchema, scope: 'project', deferLoading: true, cli: { command: name.replace(/_/g, '-'), examples },
    answer: async () => {
      const project = await requireProjectAsync(name);
      return project.ok ? legacyArrangementRefusal(name) : project.errorResult;
    },
  };
}
const { answer: list, ...listed } = shared('list_transition_pairs');
const { answer: generate, ...generated } = shared('generate_transition_options');
const { answer: select, ...selected } = shared('select_transition');
const { answer: remove, ...removed } = shared('remove_transition_option');

// None of them changes the project, so no window reads it again: what a window shows of them follows the change event.
export const songTransitionTools: ToolDefinition[] = [
  { ...listed, name: 'list_transition_pairs', readOnly: true, handler: list },
  {
    ...generated, name: 'generate_transition_options', asyncJob: true, uiReload: false, emits: [],
    emitsNone: 'The transitions are kept beside the project: no project state changes. The job says how far it is, and the Transitions tab has a change event of its own.',
    handler: generate,
  },
  {
    ...selected, name: 'select_transition', uiReload: false, emits: [],
    emitsNone: 'The choice is kept beside the project: no project state changes. The Transitions tab has a change event of its own.',
    handler: select,
  },
  {
    ...removed, name: 'remove_transition_option', uiReload: false, emits: [],
    emitsNone: 'The transitions are kept beside the project: no project state changes. The Transitions tab has a change event of its own.',
    handler: remove,
  },
];

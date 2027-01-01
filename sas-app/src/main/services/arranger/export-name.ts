/** What a project's export is called: the name it was given last, else "<Project> Bounce". Kept with the app's settings, not in the song. */
import { store } from '../../config-store';

const KEY = 'arrangementExportNames';
/** Projects that are remembered; the one named longest ago goes first. */
const MOST = 100;

const ownName = (projectName: string | null | undefined): string => `${projectName || 'Project'} Bounce`;

function names(): Array<[projectId: string, name: string]> {
  const kept: unknown = store?.get(KEY);
  return Array.isArray(kept) ? kept.filter((one): one is [string, string] => Array.isArray(one) && typeof one[0] === 'string' && typeof one[1] === 'string') : [];
}

export function exportNameFor(projectId: string, projectName: string | null | undefined): string {
  return names().find(([id]) => id === projectId)?.[1] ?? ownName(projectName);
}

/** The project's own name is not kept: it changes with the project. */
export function keepExportName(projectId: string, projectName: string | null | undefined, name: string): void {
  const others = names().filter(([id]) => id !== projectId);
  store?.set(KEY, name === ownName(projectName) ? others : [...others, [projectId, name]].slice(-MOST));
}

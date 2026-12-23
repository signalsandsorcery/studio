import { unreadableProjectText } from './browserProjectPersistence';
import { getBrowserPluginStateStore, leftUnreadKey } from './browserPluginState';

/**
 * The text of a project's saved data that Studio cannot read, or null. `left`: the project is open from its last
 * save, and the text is what could not be read when it was left.
 */
export function unreadableProject(projectId: string): { left: boolean; text: string } | null {
  const now = [unreadableProjectText(projectId), getBrowserPluginStateStore().unreadText(projectId)]
    .filter((text): text is string => text !== null);
  if (now.length) return { left: false, text: now.join('\n') };
  const left = localStorage.getItem(leftUnreadKey(projectId));
  return left === null ? null : { left: true, text: left };
}

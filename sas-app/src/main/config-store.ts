/** Shared settings binding; importing it never opens settings storage. */
import Store from 'electron-store';
export let store: Store;
export function initializeSettingsStore(): void {
  if (!store) store = new Store();
}

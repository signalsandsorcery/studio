import type { CoreSceneContractView } from '../../shared/types/core-scene-contract';
/** Current session only. Entry identity rejects old-ref asynchronous completions after undo/deletion/reopen. */
export interface ContractCacheEntry { view: CoreSceneContractView; pending?: Promise<void>; bytes: number }
export class CoreSceneContractCache {
  session: string | null = null;
  pinned: string | null = null;
  readonly entries = new Map<string, ContractCacheEntry>();
  reset(session: string | null): void { this.session = session; this.pinned = null; this.entries.clear(); }
  set(sceneId: string, entry: ContractCacheEntry): void {
    this.entries.delete(sceneId);
    while (this.entries.size >= 128) {
      const victim = [...this.entries.keys()].find(id => id !== this.pinned);
      if (!victim) break;
      this.entries.delete(victim);
    }
    this.entries.set(sceneId, entry);
    this.trim();
  }
  trim(): void {
    let bytes = [...this.entries.values()].reduce((n, e) => n + e.bytes, 0);
    for (const [id, entry] of this.entries) {
      if (bytes <= 8 * 1024 * 1024) break;
      if (id === this.pinned) continue;
      bytes -= entry.bytes; this.entries.delete(id);
    }
  }
}

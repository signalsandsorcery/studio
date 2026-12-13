/**
 * @jest-environment node
 *
 * S-485 (red team M5): the renderer reloads its project view on `core:document-changed`, and LoopWorkstation wires
 * that reload (a source check: the component is too large to mount here).
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect } from '@jest/globals';
import { CORE_DOCUMENT_CHANGED, subscribeCoreDocumentReload, type DomainEventsBridge } from '../core-document-reload';

describe('subscribeCoreDocumentReload', () => {
  it('subscribes the reload to core:document-changed and unsubscribes', () => {
    const subs: Array<{ type: string; cb: () => void }> = [];
    const bridge: DomainEventsBridge = {
      onDomainEvent: (type: string, cb: () => void) => {
        const s = { type, cb };
        subs.push(s);
        return () => subs.splice(subs.indexOf(s), 1);
      },
    };
    const reasons: string[] = [];
    const off = subscribeCoreDocumentReload(bridge, (r) => reasons.push(r));
    expect(subs.map((s) => s.type)).toEqual([CORE_DOCUMENT_CHANGED]);
    subs[0]?.cb();
    expect(reasons).toEqual(['core:document-changed']);
    off();
    expect(subs).toEqual([]);
  });

  it('is a no-op without the bridge', () => {
    expect(() => subscribeCoreDocumentReload(undefined, () => undefined)()).not.toThrow();
  });

  it('LoopWorkstation hands it the debounced full reload and releases it', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../components/LoopWorkstation.tsx'), 'utf8');
    expect(src).toMatch(/const cleanupCore = subscribeCoreDocumentReload\(windowDomainEvents\(\), scheduleFullReload\);/);
    expect(src).toMatch(/cleanupCore\(\);/);
  });
});

/**
 * #558: the core editor's name for a slot the engine core loaded by app id (its identifier a bare class id) is the
 * scan's display name, so the words and the Surge guard rule see "Surge XT"; anything else is named as before.
 */
import { describe, it, expect, jest } from '@jest/globals';

const mockScanName = jest.fn<(id: string) => Promise<string | null>>();
jest.mock('../core-plugin-hosting', () => ({ scanNameOfClassId: (id: string) => mockScanName(id) }));

import { coreEditorSlotName, instrumentEditorGuard } from '../core-plugin-editors';
import type { CoreSlot } from '../core-document';

const slot = (type: string, fields: Record<string, unknown>): CoreSlot => ({ id: 's1', type, enabled: true, fields } as unknown as CoreSlot);

describe('the core editor slot name (#558)', () => {
  it('names a class-id slot by the scan, so Surge XT gets no reset guard', async () => {
    mockScanName.mockImplementation(async (id: string) => (id === 'abcdef019182faeb566d624153675854' ? 'Surge XT' : null));
    const name = await coreEditorSlotName(slot('external', { identifier: 'abcdef019182faeb566d624153675854' }));
    expect(name).toBe('Surge XT');
    expect(instrumentEditorGuard(name)).toBe(false);
  });

  it('falls back as before: an unknown class id, a plugin identifier, a built-in', async () => {
    mockScanName.mockResolvedValue(null);
    expect(await coreEditorSlotName(slot('external', { identifier: '0123456789abcdef0123456789abcdef' }))).toBe('0123456789abcdef0123456789abcdef');
    expect(await coreEditorSlotName(slot('external', { identifier: 'VST3-Diva-1a2b3c4d-5e6f7a8b' }))).toBe('Diva');
    expect(await coreEditorSlotName(slot('sampler', {}))).toBe('Sampler');
  });
});

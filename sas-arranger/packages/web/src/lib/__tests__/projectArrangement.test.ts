/**
 * One arrangement per project (D-051): the project's desktop arrangement is
 * its desktop lineage — the newest head if pre-D-051 data left several —
 * never a cloud lineage; its address doesn't name the lineage.
 */
import { describe, expect, it } from 'vitest';
import type { HeadArrangement } from '@signalsandsorcery/arranger-contract';

import { projectArrangement, projectArrangementPath } from '../projectArrangement';

const lineage = (id: string, origin: 'desktop' | 'cloud', at: string | null): HeadArrangement => ({
  arrangement_id: id,
  origin,
  doc_id: origin === 'desktop' ? `doc-${id}` : null,
  title: id,
  head_draft_id: `d-${id}`,
  doc_hash: null,
  contract_version: null,
  status: null,
  preview_status: null,
  master_source: null,
  head_created_at: at,
});

describe('projectArrangement', () => {
  it('is the desktop lineage; cloud lineages are drafts, not it', () => {
    expect(projectArrangement({ arrangements: [lineage('c1', 'cloud', '2026-09-30T00:00:00Z'), lineage('a1', 'desktop', '2026-09-29T00:00:00Z')] })?.arrangement_id).toBe('a1');
  });

  it('pre-D-051 data with several: the newest head wins (as the gateway relinks the newest)', () => {
    const arrangements = [lineage('old', 'desktop', '2026-09-01T00:00:00Z'), lineage('new', 'desktop', '2026-09-28T00:00:00Z'), lineage('unsynced', 'desktop', null)];
    expect(projectArrangement({ arrangements })?.arrangement_id).toBe('new');
  });

  it('none yet: null (also before the head loads)', () => {
    expect(projectArrangement({ arrangements: [lineage('c1', 'cloud', null)] })).toBeNull();
    expect(projectArrangement(undefined)).toBeNull();
  });

  it('its address names the project only', () => {
    expect(projectArrangementPath('p 1')).toBe('/p/p%201/arrangement');
  });
});

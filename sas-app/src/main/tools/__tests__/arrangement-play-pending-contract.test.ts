/**
 * @jest-environment node
 *
 * S-192 #4 (sas-docs): arrangement_play's description / outputSchema never mentioned `pending` (a Play queued behind
 * the arrangement's audio prep, S-176), and its error list was stale. The contract documents pending, and
 * arrangement_status's schema carries playPending. (S-591C: the cases that drove the legacy arrangement runtime are
 * gone with it; a core project's play and status are core-transport-handlers.ts.)
 */
import { arrangement_play, arrangement_status } from '../arrangement-tools';

describe('S-192: a queued Play, as agents see it', () => {
  it('the contract documents pending (description + outputSchema), and the refusal codes it can meet', () => {
    expect(arrangement_play.description).toMatch(/pending:true/);
    expect(arrangement_play.description).toMatch(/ARRANGEMENT_AT_END/);
    expect((arrangement_play.outputSchema as { properties: Record<string, unknown> }).properties.pending).toEqual({ type: 'boolean' });
    expect((arrangement_status.outputSchema as { properties: Record<string, unknown> }).properties.playPending).toEqual({ type: 'boolean' });
  });
});

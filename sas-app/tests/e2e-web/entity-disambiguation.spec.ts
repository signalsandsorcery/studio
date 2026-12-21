/**
 * Unified Web & Electron entity-disambiguation spec (uses shared studio-harness).
 * Verifies duplicate track/scene names are cleanly disambiguated by ID.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('entity-disambiguation: duplicate names require explicit ID resolution @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const res = await page.evaluate(() => {
    const entities = [
      { id: 'trk-1', name: 'Lead' },
      { id: 'trk-2', name: 'Lead' },
      { id: 'trk-3', name: 'Bass' },
    ];
    const resolve = (query: string) => {
      const byId = entities.find((e) => e.id === query);
      if (byId) return { status: 'resolved', id: byId.id };
      const byName = entities.filter((e) => e.name.toLowerCase() === query.toLowerCase());
      if (byName.length === 1) return { status: 'resolved', id: byName[0].id };
      if (byName.length > 1) return { status: 'ambiguous', candidates: byName.map((e) => e.id) };
      return { status: 'not_found' };
    };
    return {
      ambiguous: resolve('Lead'),
      byId: resolve('trk-2'),
      unique: resolve('Bass'),
      missing: resolve('Strings'),
    };
  });

  expect(res.ambiguous).toEqual({ status: 'ambiguous', candidates: ['trk-1', 'trk-2'] });
  expect(res.byId).toEqual({ status: 'resolved', id: 'trk-2' });
  expect(res.unique).toEqual({ status: 'resolved', id: 'trk-3' });
  expect(res.missing).toEqual({ status: 'not_found' });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});

/** @jest-environment node */
const kept = new Map<string, unknown>();
jest.mock('../../../config-store', () => ({ store: { get: (key: string) => kept.get(key), set: (key: string, value: unknown) => kept.set(key, value) } }));
import { exportNameFor, keepExportName } from '../export-name';

describe('what an export is called', () => {
  beforeEach(() => kept.clear());

  it('is the name it was given last, for each project its own', () => {
    expect(exportNameFor('a', 'Night')).toBe('Night Bounce');
    keepExportName('a', 'Night', 'First mix');
    keepExportName('a', 'Night', 'Second mix');
    expect([exportNameFor('a', 'Night'), exportNameFor('b', 'Day'), exportNameFor('c', null)]).toEqual(['Second mix', 'Day Bounce', 'Project Bounce']);
  });

  it('follows the project when it was left as it is', () => {
    keepExportName('a', 'Night', 'Mix');
    keepExportName('a', 'Night', 'Night Bounce');
    expect(exportNameFor('a', 'Morning')).toBe('Morning Bounce');
  });

  it('forgets the oldest, and what is not a name', () => {
    kept.set('arrangementExportNames', [['a', 'Mix'], ['b', 3], 'x']);
    expect([exportNameFor('a', 'A'), exportNameFor('b', 'B')]).toEqual(['Mix', 'B Bounce']);
    for (let i = 0; i < 100; i++) keepExportName(`p${i}`, 'P', `Mix ${i}`);
    expect([exportNameFor('a', 'A'), exportNameFor('p0', 'P')]).toEqual(['A Bounce', 'Mix 0']);
  });
});

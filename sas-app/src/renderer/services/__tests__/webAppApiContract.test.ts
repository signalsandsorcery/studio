/** Desktop's preload is the contract of `window.electronAPI`. This holds the Web host to it, call by call. */
import { declaredMethods } from './appInterface';
import { loadBrowserShim } from './loadBrowserShim';
import { unsupportedOnWebResult } from '../unsupportedOnWeb';
import { WEB_ABSENT_CALLS, WEB_MISSING_CALLS } from '../webMissingCalls';

describe('the Web host has every call of the app interface, or says why not', () => {
  const declared = declaredMethods().filter((p) => !p.includes('(type '));
  const listed = [...WEB_ABSENT_CALLS];
  const refused = Object.entries(WEB_MISSING_CALLS).flatMap(([feature, calls]) => calls.map((call) => [call, feature] as const));
  let missing: string[] = [];
  let at: (p: string) => unknown;

  beforeAll(() => {
    const api = loadBrowserShim<Record<string, unknown>>();
    at = (p) => p.split('.')
      .reduce<unknown>((o, key) => (o as Record<string, unknown> | undefined)?.[key], api);
    missing = declared.filter((p) => typeof at(p) !== 'function');
  });

  it('reads the interface', () => {
    expect(declared.length).toBeGreaterThan(300);
    expect(declared).toEqual(expect.arrayContaining(['scene.setLevel', 'undo.undo', 'pluginHost.invoke']));
  });

  it('has no missing call that is not listed', () => {
    expect(missing.filter((p) => !listed.includes(p))).toEqual([]);
  });

  it.each(refused)('%s is refused by name', async (call, feature) => {
    expect(declared).toContain(call);
    expect(await (at(call) as () => Promise<unknown>)()).toEqual(unsupportedOnWebResult(feature));
  });

  it('lists nothing that is built, or that is no longer in the interface', () => {
    expect(listed.filter((p) => !missing.includes(p))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
  });
});

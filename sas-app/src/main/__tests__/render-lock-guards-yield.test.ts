/**
 * S-115 guard (D-053, "the user always wins"): every path that refuses a
 * user action while the render lock is held must FIRST ask background work
 * (the arranger's stem prep) to step aside — `yieldBackgroundRender()` —
 * and only refuse for a render the user started. Otherwise Steve's Play is
 * refused by our own idle refresh ("Arrangement stem render in progress").
 * Static: each guard's yield must come before its lock check.
 */
import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..');

/** [file, the guard's lock check] — the yield must precede it in the same file. */
const GUARDS: Array<[string, string]> = [
  ['ipc-handlers/deck.ts', 'if (isTransitionRenderInProgress())'],
  ['services/deck-load-service.ts', 'if (isTransitionRenderInProgress())'],
  ['services/plugin-host-mixins/recording.ts', 'if (isTransitionRenderInProgress())'],
  ['tools/lib/prerequisites.ts', 'busy = !!mod.isTransitionRenderInProgress?.()'],
];

describe('render-lock guards yield background work before refusing (S-115)', () => {
  it.each(GUARDS)('%s', (file, check) => {
    const source = fs.readFileSync(path.join(SRC, file), 'utf8');
    const at = source.indexOf(check);
    expect(at).toBeGreaterThan(-1);
    const before = source.slice(Math.max(0, at - 600), at);
    expect(before).toMatch(/yieldBackgroundRender\??\.?\(/);
  });

  it('the lock itself: a user-invoked withLock waits for a yieldable holder', () => {
    const source = fs.readFileSync(path.join(SRC, 'services/transition-render-lock.ts'), 'utf8');
    const withLock = source.indexOf('async withLock<T>');
    const refuse = source.indexOf('throw new ConcurrentTransitionRenderError()', withLock);
    const yieldCall = source.indexOf('await this.yieldToUser()', withLock);
    expect(yieldCall).toBeGreaterThan(withLock);
    expect(yieldCall).toBeLessThan(refuse);
  });
});

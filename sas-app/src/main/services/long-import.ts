/**
 * Sound files on their way into the project.
 *
 * The engine answers an import within 4 seconds. A longer copy is answered `IMPORT_TIMEOUT` and goes on: nothing was
 * added, and the same request again joins the copy, or is answered at once when it is done. So Studio asks again.
 *
 * But a copy past its 4 seconds is given up as soon as ANOTHER file waits behind it. Two long imports that both ask again
 * would end each other for ever, and a small one would end a long one. So they are sent one after another.
 */
import { promises as fs } from 'fs';

interface Answer {
  ok: boolean;
  errorCode?: string;
}

/** What a slow disk or a network drive still reaches, and the time that every file gets. */
const SLOWEST_BYTES_PER_MS = 2000;
const AT_LEAST_MS = 30_000;

let last: Promise<unknown> = Promise.resolve();

/** Runs `ask` when the imports before it are over, and again while the engine still copies. `ask` throws when its project is gone. */
export function importInTurn<T extends Answer>(files: readonly string[], ask: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const mine = last.then(async () => {
    let answer = await ask();
    if (!stillCopying(answer)) return answer;
    const sizes = await Promise.all(files.map((file) => fs.stat(file).then((at) => at.size, () => 0)));
    const until = now() + AT_LEAST_MS + sizes.reduce((sum, size) => sum + size, 0) / SLOWEST_BYTES_PER_MS;
    while (stillCopying(answer) && now() < until) answer = await ask();
    return answer;
  });
  last = mine.catch(() => undefined);
  return mine;
}

// The engine waits those 4 seconds itself before it says so: no pause is needed between two requests.
const stillCopying = (answer: Answer): boolean => !answer.ok && answer.errorCode === 'IMPORT_TIMEOUT';

/**
 * Asks the address an artist gave for a song's pictures whether the files are there, and whether other sites may
 * show them. It runs only when the artist asks for it, sends nothing but the request for each file (no account, no
 * name of the project), and reads no file: a HEAD, or the first byte where a server takes no HEAD.
 */
import { checkedBaseAddress } from '../../../shared/sasplay/song-visuals';

/** The site that plays published songs: the stage there may show a film only when the film's server says so. */
export const PLAYER_SITE = 'https://signalsandsorceryapi.com';
const WAIT_MS = 8000;
const AT_ONCE = 4;

export interface AddressCheck {
  /** The folder's address, as it was asked. */
  address: string;
  files: number;
  /** Not there: the server's answer for each. */
  missing: { file: string; status: number }[];
  /** There, but without the header that lets the player's site show them on its stage. */
  unshared: string[];
  /** No answer at all: the reason for each. */
  unreachable: { file: string; why: string }[];
  /** What this means, in words. */
  words: string;
}

export type Ask = (address: string, init: { method: string; headers: Record<string, string>; redirect: 'follow'; signal: AbortSignal }) => Promise<{ status: number; headers: { get(name: string): string | null }; body?: { cancel(): Promise<void> } | null }>;

const named = (files: readonly string[]): string => (files.length <= 3 ? files.join(', ') : `${files.slice(0, 3).join(', ')} and ${files.length - 3} more`);
const count = (n: number): string => (n === 1 ? '1 file' : `${n} files`);

/** What a check found, in one or two sentences. */
export function checkWords(found: Omit<AddressCheck, 'words'>): string {
  const { files, missing, unshared, unreachable } = found;
  if (unreachable.length === files) return `The address did not answer (${unreachable[0].why}). Is it written right, and is the server up?`;
  const said: string[] = [];
  if (missing.length) said.push(`${count(missing.length)} of ${files} ${missing.length === 1 ? 'is' : 'are'} not there (the server says ${[...new Set(missing.map(({ status }) => status))].join(', ')}): ${named(missing.map(({ file }) => file))}.`);
  if (unreachable.length) said.push(`${count(unreachable.length)} did not answer: ${named(unreachable.map(({ file }) => file))}.`);
  if (unshared.length) said.push(`${unshared.length === files ? 'The files are there, but the' : `${count(unshared.length)} ${unshared.length === 1 ? 'is' : 'are'} there, but the`} server does not let the music site show them on its stage: it sends no Access-Control-Allow-Origin header. Allow ${PLAYER_SITE}, or every site.`);
  return said.length ? said.join(' ') : `All ${count(files)} are there, and the music site may show them.`;
}

/**
 * Asks for every file of the pack at `baseAddress`. Only an https address can be asked: a path on the song's own
 * server exists only once the song is published. Throws StoryboardError for an address that cannot be one.
 */
export async function checkAddresses(baseAddress: string, files: readonly string[], ask: Ask = fetch as unknown as Ask): Promise<AddressCheck | { cannot: string }> {
  const base = checkedBaseAddress(baseAddress);
  if (!base.startsWith('https://')) return { cannot: 'This is a folder beside the song on its own server: it can be looked at only when the song is published.' };
  if (files.length === 0) return { cannot: 'The song has no picture files yet.' };
  const found: Omit<AddressCheck, 'words'> = { address: base, files: files.length, missing: [], unshared: [], unreachable: [] };
  const one = async (file: string): Promise<void> => {
    const at = `${base}/${encodeURIComponent(file)}`;
    const request = async (method: 'HEAD' | 'GET') => {
      const answer = await ask(at, { method, headers: { Origin: PLAYER_SITE, ...(method === 'GET' ? { Range: 'bytes=0-0' } : {}) }, redirect: 'follow', signal: AbortSignal.timeout(WAIT_MS) });
      await answer.body?.cancel().catch(() => undefined);
      return answer;
    };
    try {
      let answer = await request('HEAD');
      if (answer.status === 405 || answer.status === 501 || answer.status === 403) answer = await request('GET'); // some stores answer no HEAD
      if (answer.status < 200 || answer.status >= 300) {
        found.missing.push({ file, status: answer.status });
        return;
      }
      const shared = answer.headers.get('access-control-allow-origin')?.trim();
      if (shared !== '*' && shared !== PLAYER_SITE) found.unshared.push(file);
    } catch (error) {
      // read by shape: an error of the network's own making need not be an Error of this module's
      const { name, message, cause } = (error ?? {}) as { name?: string; message?: string; cause?: { code?: string } };
      const why = name === 'TimeoutError' ? `no answer in ${WAIT_MS / 1000} seconds` : (cause?.code ?? message ?? String(error));
      found.unreachable.push({ file, why });
    }
  };
  const waiting = [...files];
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, waiting.length) }, async () => {
    for (let file = waiting.shift(); file !== undefined; file = waiting.shift()) await one(file);
  }));
  const order = (a: string, b: string): number => files.indexOf(a) - files.indexOf(b);
  found.missing.sort((a, b) => order(a.file, b.file));
  found.unshared.sort(order);
  found.unreachable.sort((a, b) => order(a.file, b.file));
  return { ...found, words: checkWords(found) };
}

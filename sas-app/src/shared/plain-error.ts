/**
 * An error as a musician reads it: what happened, and what to do. Most answers are sentences already and stay as they
 * are; what an engine socket, the system or a thrown exception says is replaced sentence by sentence, so the words around
 * it ("The contract was not saved.") stay. The original belongs in the log.
 */
import { isDiskFullText } from './disk-space-message';

export const DID_NOT_WORK = 'This did not work. Try again. If it keeps failing, save a report in Settings, Diagnostics.';

const ENGINE = 'The audio engine does not answer. If it hangs it is started again by itself: wait half a minute, then try again.';
const RAW: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(EACCES|EPERM|EROFS)\b/, 'That folder or file may not be written or read. Choose another folder, or allow access to it in the system settings.'],
  [/\bENOENT\b|no such file or directory/i, 'A file or folder it needs is not there any more. If it is on another disk, connect that disk, then try again.'],
  [/\bfetch failed\b|\bFailed to fetch\b|\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN)\b|net::ERR_/, 'There is no connection to the internet. Check it, then try again.'],
  [/\b(ECONNREFUSED|ECONNRESET|EPIPE)\b|\bSocket (write failed|not available)|^socket closed|\bEngine (connection (retired|superseded)|shutdown|not initialized)|(Not|Failed to) connect(ed)? to the audio engine|Connection timeout to the audio engine|\bengine_unreachable\b/i, ENGINE],
  [/\btimed? ?out after \d+ ?ms|\bRequest timeout\b|\b(did not (answer|finish)) within \d+ ?ms/i, 'It took too long and was given up. Wait a moment, then try again.'],
  [/\bNo (active )?project( is)? bound\b|^No active project\b|^no_project(_bound)?$/i, 'No project is open. Open one, then try again.'],
  [/\bPROJECT_STILL_LOADING\b|\bproject document is not loaded yet\b/i, 'The project is still opening. Try again in a moment.'],
  [/\bSEQ_CONFLICT\b|\bconcurrent edit\b/i, 'Something else changed the song at the same moment. Try again.'],
];
/** What only a programmer reads: a bare code, or an exception of the language. */
const CODE = /^[A-Za-z]+([_.:][A-Za-z0-9]+)+\.?$|^[A-Z][A-Z0-9_]{4,}$|^(Unknown error|\[object Object\]|undefined|null)\.?$/;
const EXCEPTION = /Cannot (read|set) propert|is not a function|is not defined|is not iterable|Unexpected (token|end of JSON)|\bexpected an? (object|array)\b/;

function textOf(error: unknown): string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
}

/** The words for `error`; `otherwise` when it says nothing a musician can use. */
export function plainError(error: unknown, otherwise: string = DID_NOT_WORK): string {
  const text = textOf(error).replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^([A-Z][A-Za-z]*)?Error:\s*/, '').trim();
  const said: string[] = [];
  let raw = false;
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const words = isDiskFullText(sentence) ? 'The disk is full. Free up space, then try again.' : RAW.find(([sign]) => sign.test(sentence))?.[1];
    raw ||= words !== undefined;
    if (!said.includes(words ?? sentence)) said.push(words ?? sentence);
  }
  if (raw) return said.join(' ');
  return !text || CODE.test(text) || EXCEPTION.test(text) ? otherwise : text;
}

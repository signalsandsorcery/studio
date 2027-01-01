/**
 * An error as a musician reads it: what happened, and what to do. Most answers are sentences already and stay as they
 * are; what an engine socket, the system or a thrown exception says is replaced sentence by sentence, so the words around
 * it ("The contract was not saved.") stay. The original belongs in the log.
 */
import { isDiskFullText } from './disk-space-message';

export const DID_NOT_WORK = 'This did not work. Try again. If it keeps failing, save a report in Settings, Diagnostics.';

const ENGINE = 'The audio engine does not answer. If it hangs it is started again by itself: wait half a minute, then try again.';
const BUSY = 'The project is busy with something else just now. Try again in a moment.';
/** What the project's engine says when it does not take a change. The first that fits counts. */
const REFUSED: ReadonlyArray<readonly [RegExp, string]> = [
  [/may already have been applied|the link dropped after the write was sent|did not confirm (application|the change)/i, 'The audio engine did not say whether the change was made. Look whether it is there before you make it again.'],
  [/\bproject is closing\b/i, 'The project was just being closed, so nothing was changed.'],
  [/\bproject is read-only\b/i, 'This project can only be read just now, so nothing was changed. Open it again, and make sure its folder may be written and the disk is not full.'],
  [/^The document (closed before|was replaced)|^PROJECT_CHANGED_WHILE_WAITING\b/i, 'Another project was opened meanwhile, so nothing was changed.'],
  [/\bAnother render is in progress\b|\bThe engine is rendering\b|\bwhile the arrangement renders\b/i, 'The engine is making an audio file just now. Wait until it is done, then try again.'],
  [/^Render exception\b|\brender passed its deadline\b|\bcould not create the render graph\b/i, 'The audio could not be made. Try again.'],
  [/\bThe import of .* failed: /i, 'That file could not be brought into the project. Try again, or choose another file.'],
  [/\bBLOB_MISSING\b/, "A file it needs is missing from the project's folder, so nothing was changed. Put the file back, then try again."],
  [/\bis frozen: /i, 'That track is frozen. Unfreeze it, then try again.'],
  [/\b(Track not found|No tracks found for scene)\b/i, 'That track is not in the song any more.'],
  [/\bScene not found\b/i, 'That scene is not in the song any more.'],
  [/\bPATH_REFUSED\b|\boutput directory is refused\b/i, 'That file or folder cannot be used. Choose another one.'],
  [/\bMODEL_LIMIT_EXCEEDED\b/i, 'That is more than a song can hold, so nothing was added.'],
  [/\bstems? (missing on disk|are not; stems are never resampled)|stems are never resampled/i, 'The sound of the arrangement has to be made again. Press Play in the Arranger, then try again.'],
  [/; retry( [a-z ]+)?\.?$/i, BUSY],
];
const RAW: ReadonlyArray<readonly [RegExp, string]> = [
  ...REFUSED,
  [/\b(EACCES|EPERM|EROFS)\b/, 'That folder or file may not be written or read. Choose another folder, or allow access to it in the system settings.'],
  [/\bENOENT\b|no such file or directory/i, 'A file or folder it needs is not there any more. If it is on another disk, connect that disk, then try again.'],
  [/\bfetch failed\b|\bFailed to fetch\b|\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN)\b|net::ERR_/, 'There is no connection to the internet. Check it, then try again.'],
  [/\b(ECONNREFUSED|ECONNRESET|EPIPE)\b|\bSocket (write failed|not available)|^socket closed|\bEngine (connection (retired|superseded)|shutdown|not initialized)|(Not|Failed to) connect(ed)? to the audio engine|Connection timeout to the audio engine|\bengine_unreachable\b|^Start the engine process first\b/i, ENGINE],
  [/\btimed? ?out after \d+ ?ms|\bRequest timeout\b|\b(did not (answer|finish)) within \d+ ?ms/i, 'It took too long and was given up. Wait a moment, then try again.'],
  [/\bNo (active )?project( is)? bound\b|^No active project\b|^no_project(_bound)?$/i, 'No project is open. Open one, then try again.'],
  [/\bPROJECT_STILL_LOADING\b|\bproject document is not loaded yet\b/i, 'The project is still opening. Try again in a moment.'],
  [/\bSEQ_(CONFLICT|MISMATCH)\b/, 'Something else changed the song at the same moment. Try again.'],
];
/** What only a programmer reads: a bare code, or an exception of the language. */
const CODE = /^[A-Za-z]+([_.:][A-Za-z0-9]+)+\.?$|^[A-Z][A-Z0-9_]{4,}$|^(Unknown error|\[object Object\]|undefined|null)\.?$/;
const NOTHING = /^(the (engine call failed|new engine refused it))\.?$|\((an? )?(integers?|booleans?|strings?|numbers?)\b[^)]*\)|^[a-z]+[A-Z]\w* (is|are|must|has)\b/;
const EXCEPTION = /Cannot (read|set) propert|is not a function|is not defined|is not iterable|Unexpected (token|end of JSON)|\bexpected an? (object|array)\b/;

function textOf(error: unknown): string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
}

/** The words for `error`; `otherwise` when it says nothing a musician can use. */
export function plainError(error: unknown, otherwise: string = DID_NOT_WORK): string {
  const text = textOf(error).replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^([A-Z][A-Za-z]*)?Error:\s*/, '')
    // An assistant's tool names itself first; the page's own title says what was tried.
    .replace(/^'[\w.]+' (refused by the project|is not available on core projects): /, '').trim();
  const said: string[] = [];
  let raw = false;
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    const words = isDiskFullText(sentence) ? 'The disk is full. Free up space, then try again.' : RAW.find(([sign]) => sign.test(sentence))?.[1];
    raw ||= words !== undefined;
    if (!said.includes(words ?? sentence)) said.push(words ?? sentence);
  }
  if (raw) return said.join(' ');
  return !text || NOTHING.test(text) || CODE.test(text) || EXCEPTION.test(text) ? otherwise : text;
}

/** Cuts and measures a recording away from the page. */
import { answerHost, type FromAway, type ToAway } from '../../../shared/audio/loops-from-words/away';

const page = self as unknown as { onmessage: ((event: MessageEvent<ToAway>) => void) | null; postMessage(message: FromAway): void };
const answer = answerHost((message) => page.postMessage(message));
page.onmessage = ({ data }): void => answer(data);

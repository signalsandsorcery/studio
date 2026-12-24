/** The thread that cuts and measures a recording, so the app answers meanwhile. */
import { parentPort } from 'worker_threads';
import { answerHost } from '../../shared/audio/loops-from-words/away';

const app = parentPort!;
app.on('message', answerHost((message) => app.postMessage(message)));

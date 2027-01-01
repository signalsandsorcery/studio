import * as net from 'node:net';
import { listenerOf } from './this-computer';

/** One call straight to the engine: this profile's app scans no plugins, and only the engine knows its host's pid. */
export const engine = (method: string, params: unknown = {}): Promise<any> => new Promise((ok, no) => {
  const socket = net.connect(Number(process.env.SAS_AUDIO_ENGINE_PORT), '127.0.0.1');
  let text = '';
  socket.on('connect', () => socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method, params })}\n`));
  socket.on('error', no);
  socket.setTimeout(120_000, () => { socket.destroy(); no(new Error(`${method}: no answer`)); });
  socket.on('data', (data) => {
    text += data;
    const lines = text.split('\n');
    text = lines.pop()!;
    const answer = lines.map((line) => JSON.parse(line)).find((message) => message.id === 77);
    if (!answer) return;
    socket.destroy();
    if (answer.error) no(new Error(`${method}: ${answer.error.message}`)); else ok(answer.result);
  });
});

/** The plug-ins the engine finds; none where it hosts none (a computer whose own ones are not to be looked at). */
export const installedPlugins = (): Promise<Array<{ name: string }>> => engine('plugin.scan')
  .catch((refused: Error) => { if (/hosts no plugins/.test(refused.message)) return []; throw refused; });

/** The engine of this profile, found by the port only it listens on. */
export const enginePid = (): number => listenerOf(process.env.SAS_AUDIO_ENGINE_PORT);

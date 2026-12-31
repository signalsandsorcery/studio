import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as net from 'node:net';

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

/** Where lsof is: /usr/sbin on macOS, /usr/bin on most Linux systems. */
export const LSOF = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(existsSync) ?? 'lsof';

/** The engine of this profile, found by the port only it listens on, or 0 while none listens. */
export const enginePid = (): number => {
  try {
    return Number(execFileSync(LSOF, ['-nPt', `-iTCP:${process.env.SAS_AUDIO_ENGINE_PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim());
  } catch (error) {
    if ((error as { status?: number }).status === 1) return 0; // lsof's way to say that it found nothing
    throw error;
  }
};

/** Sends a signal to this profile's engine and gives its pid. Never to 0: that would be every process of the test run itself. */
export const signalEngine = (signal: NodeJS.Signals): number => {
  const pid = enginePid();
  if (!(pid > 1)) throw new Error(`no engine to send ${signal} to`);
  process.kill(pid, signal);
  return pid;
};

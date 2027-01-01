import type { ElectronApplication } from '@playwright/test';
import { needsRecording } from './this-computer';

/**
 * A stand-in for the engine's recording: the test machines have no input, and the engine opens one only beside a real
 * output. It sits on the app's connection to the engine and answers the recording calls in the engine's own shapes.
 * Everything else, and all sound, is the real engine.
 *
 * Real here: the Recorder panel, the app's take store, the loop's boundaries, the tracks, their clips, Undo, the project.
 * Not real: the input and its level, the moment a take is cut (when the call arrives, not at the engine's sample), the
 * recording store. A take is a tone, each half as loud as the one before; it is put on its track by the engine's ordinary
 * "add a clip", so the clip does not carry the name of its recording.
 */
/** `opened`: every call that opens the input, by the engine's name for it (OPENS_INPUT). `closed`: how often it was closed. */
export interface StandIn { calls: string[]; opened: string[]; closed: number; sessions: { sid: string; state: string; chunks: number }[] }

/**
 * `slow`: how many ms the input takes to open, by whichever call opens it; an open one answers at once. `clicks`: the input hears a click on every beat at 120, at the moment the
 * deck plays it, in place of the tone; `loop` is the part of the scene that goes round then, in seconds. `tellsPlace`: a
 * take says where the deck was at its first frame, as an engine does that knows it. A take that ran before the deck always
 * says where the deck began in it, and its later parts where the deck was.
 */
export interface Hearing { slow?: number; clicks?: boolean; loop?: { from: number; length: number }; tellsPlace?: boolean }

export const standInInput = (app: ElectronApplication, folder: string, hearing: Hearing = {}): Promise<void> => {
  needsRecording();
  return app.evaluate((_electron, [dir, { slow = 0, clicks = false, loop = { from: 0, length: 2 }, tellsPlace = false }]) => {
  type Message = { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown };
  type Session = { sid: string; state: string; from: number; first?: boolean; chunks: Map<number, { filePath: string; durationMs: number }> };
  const { Socket } = process.getBuiltinModule('node:net'), fs = process.getBuiltinModule('node:fs'), { join } = process.getBuiltinModule('node:path');
  const RATE = 48_000, DEVICE = { deviceId: 'stand-in', label: 'Stand-in input', isDefault: true, channelCount: 1 };
  // Of the engine's calls that need an input device, those that open it: for the level meter, for a take, to measure the
  // delay. The others list the devices, read the level, clear the clip light, or close it again. Choosing one opens nothing.
  const OPENS_INPUT = ['audio.startInputMonitoring', 'audio.startRecording', 'audio.probeInputOnset'];
  const calls: string[] = [], opened: string[] = [], sessions = new Map<string, Session>(), attaching = new Map<unknown, { operationId: unknown }>();
  let live: Session | undefined, made = 0, refusing = false, closed = 0, open = false;
  /** An event of the engine, on the connection that the recording calls came by. */
  let tellApp = (_event: string, _params: unknown): void => {};
  /** The engine ends the take: with a last file, or before the first sound with a notice and no file. */
  const endTake = (why: string, empty: boolean) => {
    if (!live) throw new Error('no take is recording');
    calls.push('ended');
    if (empty) tellApp('projectNotice', { kind: 'takeEndedEmpty', why });
    else tellApp('recording.chunkFinalized', { ...cut(live), interrupted: why });
    live.state = 'stopped'; live = undefined;
  };
  Object.assign(globalThis, { endTake, refuseTakes: (on: boolean) => { refusing = on; }, standIn: () => ({ calls, opened, closed, sessions: [...sessions.values()].map(s => ({ sid: s.sid, state: s.state, chunks: s.chunks.size })) }) });

  /** The moment at which the deck was at the scene's start (or would have been), and where it is at another, in frames. */
  let began = 0;
  /** When the engine said that the deck runs: a take that was there by then ran first. */
  let told = 0;
  const placeAt = (time: number) => {
    const at = (time - began) / 1000;
    return Math.round((at < loop.from + loop.length ? at : loop.from + (at - loop.from) % loop.length) * RATE);
  };
  const cut = (session: Session) => {
    const now = performance.now(), frames = Math.max(1, Math.round((now - session.from) / 1000 * RATE)), chunkIndex = session.chunks.size + 1;
    const loud = 0.2 / 2 ** (chunkIndex - 1), wav = Buffer.alloc(44 + frames * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(RATE, 24); wav.writeUInt32LE(RATE * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 2, 40);
    const opens = told > session.from, place = opens && began > session.from ? -Math.round((began - session.from) / 1000 * RATE) : placeAt(session.from), hertz = clicks ? 2000 : 480;
    for (let i = 0; i < frames; i++) if (!clicks || (place + i >= 0 && (place + i) % (RATE / 2) < 480)) wav.writeInt16LE(Math.round(32767 * loud * Math.sin(2 * Math.PI * hertz * i / RATE)), 44 + i * 2);
    const filePath = join(dir, 'audio', session.sid, `chunk-${chunkIndex}.wav`);
    fs.writeFileSync(filePath, wav);
    if (opens) session.first = true;
    const lies = opens ? { deckStart: { chunkFrame: Math.max(0, -place), deckPositionFrames: Math.max(0, place) } } : tellsPlace || session.first ? { deckPositionFrames: place } : {};
    session.from = now;
    const chunk = { filePath, chunkIndex, durationMs: frames / RATE * 1000, sampleRate: RATE, channels: 1, recorderSampleStart: -1, recorderSampleEnd: -1, boundaryHostTimeNs: -1, ...lies };
    session.chunks.set(chunkIndex, chunk);
    return chunk;
  };

  /** The engine's answer to one call, or undefined for a call that goes on to the engine. */
  const answer = (method: string, params: Record<string, unknown>, tell: (event: string, params: unknown) => void): { result: unknown } | { error: unknown } | undefined => {
    switch (method) {
      case 'audio.listInputDevices': return { result: { devices: [DEVICE] } };
      case 'audio.getCurrentInputDevice': return { result: { deviceId: DEVICE.deviceId, label: DEVICE.label } };
      case 'audio.canRecordWithRouting': return { result: { canRecord: true, reason: 'same_device_shared_clock' } };
      case 'audio.getInputLevel': case 'audio.getRecordingInputLevel': return { result: { peakDb: live ? -20 : -120, peakLinear: live ? 0.1 : 0, clipped: false, active: open } };
      case 'audio.startInputMonitoring': open = true; return { result: { success: true } };
      case 'audio.stopInputMonitoring': closed++; open = open && !!live; return { result: { success: true } };
      case 'audio.startRecording': {
        calls.push('start');
        open = true;
        const sid = String(++made).padStart(32, '0');
        fs.mkdirSync(join(dir, 'audio', sid), { recursive: true });
        live = { sid, state: 'recording', from: performance.now(), chunks: new Map() };
        sessions.set(sid, live);
        return { result: { success: true, sessionId: sid } };
      }
      case 'audio.markRecordingChunkBoundary':
        calls.push('boundary');
        if (live) tell('recording.chunkFinalized', cut(live));
        return { result: { success: true } };
      case 'audio.stopRecording': {
        calls.push('stop');
        // The engine's answer when no take runs: a success with nothing in it.
        if (!live) return { result: { finalChunkPath: '', chunkIndex: 0, durationMs: 0, sampleRate: 0, channels: 0, recorderSampleStart: -1, recorderSampleEnd: -1, boundaryHostTimeNs: -1 } };
        const { filePath, ...last } = cut(live);
        tell('recording.chunkFinalized', { filePath, ...last });
        live.state = 'stopped'; live = undefined;
        return { result: { finalChunkPath: filePath, ...last } };
      }
      // Never the engine's own answer: on a computer with an input it would listen.
      case 'audio.probeInputOnset':
        return { error: { code: -32000, message: 'No output', data: { code: 'NOT_AVAILABLE', details: { why: 'noOutput' } } } };
      case 'recStore.status': return { result: { state: 'ready' } };
      case 'recStore.inventory': return { result: { sessions: [...sessions.values()].map(({ sid, state }) => ({ sid, state })) } };
      case 'recStore.readSession': {
        const session = sessions.get(String(params.sid));
        return session ? { result: { sid: session.sid, state: session.state, lastChunkIndex: session.chunks.size } }
          : { error: { code: -32000, message: 'No such session', data: { code: 'NOT_FOUND' } } };
      }
      case 'recStore.retireSession': calls.push('retire'); return { result: { complete: true } };
      case 'recStore.deleteAudio':
        calls.push('delete');
        sessions.delete(String(params.sid));
        fs.rmSync(join(dir, 'audio', String(params.sid)), { recursive: true, force: true });
        return { result: { deleted: true } };
    }
    return undefined;
  };

  const { write } = Socket.prototype;
  Socket.prototype.write = function (this: InstanceType<typeof Socket>, data: unknown, ...rest: unknown[]) {
    const send = (text: unknown) => (write as (...all: unknown[]) => boolean).call(this, text, ...rest);
    if (this.remoteAddress !== '127.0.0.1' || typeof data !== 'string' || !/"(audio\.\w*(nput|ecording|outing)\w*|recStore\.\w+)"/.test(data)) return send(data);
    const reply = (message: unknown) => setImmediate(() => this.emit('data', Buffer.from(`${JSON.stringify(message)}\n`)));
    tellApp = (event, told) => reply({ jsonrpc: '2.0', method: `event.${event}`, params: told });
    const onward = data.split('\n').filter(line => {
      if (!line) return false;
      const { id, method = '', params = {} } = JSON.parse(line) as Message;
      if (OPENS_INPUT.includes(method)) opened.push(method);
      if (method === 'recStore.attach') {
        calls.push('attach');
        if (!refusing) return true;
        reply({ jsonrpc: '2.0', id, result: { operationId: params.operationId, outcome: { kind: 'refused', code: 'digestMismatch', retryable: false } } });
        return false;
      }
      const tell = (event: string, told: unknown) => reply({ jsonrpc: '2.0', method: `event.${event}`, params: told });
      if (slow && !open && (method === 'audio.startRecording' || method === 'audio.startInputMonitoring')) {
        setTimeout(() => reply({ jsonrpc: '2.0', id, ...answer(method, params, tell) }), slow);
        return false;
      }
      const answered = answer(method, params, tell);
      if (answered) reply({ jsonrpc: '2.0', id, ...answered });
      return !answered;
    }).map(line => {
      const message = JSON.parse(line) as Message;
      if (message.method !== 'recStore.attach') return line;
      const { operationId, sid, chunkIndex, target, group } = message.params as { group?: string; operationId: string; sid: string; chunkIndex: number; target: { trackId: string; startFrames: number } };
      attaching.set(message.id, { operationId });
      return JSON.stringify({ ...message, method: 'audio.addClip', params: { trackId: target.trackId, filePath: sessions.get(sid)?.chunks.get(chunkIndex)?.filePath, position: target.startFrames / RATE, actor: 'app', ...(group === undefined ? {} : { group }) } });
    });
    return onward.length ? send(`${onward.join('\n')}\n`) : true;
  } as typeof write;
  // The engine's answer to "add a clip", told to the app as the answer to "attach this take".
  const { emit } = Socket.prototype;
  const partial = new WeakMap<object, string>();
  Socket.prototype.emit = function (this: InstanceType<typeof Socket>, event: string | symbol, ...all: unknown[]) {
    if (event === 'data' && this.remoteAddress === '127.0.0.1' && Buffer.isBuffer(all[0]) && all[0].includes('"event.transportAdvancing"')) {
      const said = /"positionSeconds":([\d.]+)/.exec(all[0].toString('latin1'));
      told = performance.now();
      began = told - Number(said?.[1] ?? 0) * 1000;
    }
    if (event === 'data' && this.remoteAddress === '127.0.0.1' && Buffer.isBuffer(all[0]) && (attaching.size || partial.has(this))) {
      const lines = ((partial.get(this) ?? '') + all[0].toString('latin1')).split('\n');
      const rest = lines.pop()!;
      if (rest) partial.set(this, rest); else partial.delete(this);
      const passed = lines.map(line => {
        if (!line.startsWith('{')) return line;
        const message = JSON.parse(line) as Message & { result?: { clipId?: string; success?: boolean } };
        const attach = message.method === undefined ? attaching.get(message.id) : undefined;
        if (!attach) return line;
        attaching.delete(message.id);
        return message.result?.clipId ? JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ...attach, outcome: { kind: 'inserted', clipId: message.result.clipId } } }) : line;
      });
      return passed.length ? (emit as (...every: unknown[]) => boolean).call(this, 'data', Buffer.from(`${passed.join('\n')}\n`, 'latin1')) : true;
    }
    return (emit as (...every: unknown[]) => boolean).call(this, event, ...all);
  } as typeof emit;
}, [folder, hearing] as const);
};

/** The engine ends the running take by itself, as when the input is unplugged. `empty`: before its first sound. */
export const endTake = (app: ElectronApplication, why: string, empty = false): Promise<void> => app.evaluate((_electron, [cause, nothing]) => (globalThis as unknown as { endTake(why: string, empty: boolean): void }).endTake(cause, nothing), [why, empty] as const);

/** From now on (or no longer) the store refuses to put a take on a track. */
export const refuseTakes = (app: ElectronApplication, on: boolean): Promise<void> => app.evaluate((_electron, refuse) => (globalThis as unknown as { refuseTakes(on: boolean): void }).refuseTakes(refuse), on);

export const standIn = (app: ElectronApplication): Promise<StandIn> => app.evaluate(() => (globalThis as unknown as { standIn(): StandIn }).standIn());

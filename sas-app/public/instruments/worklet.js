// Generic AudioWorkletProcessor hosting any WEB_INSTRUMENT_ABI_V1 (0x46574901) WebAssembly
// synthesizer registered in globalThis.webInstruments[instrumentId].
// Speaks Studio Web's transport protocol: plan / launch / notes / reset / dispose.
// Zero ES imports; zero allocations inside process().

const QUANTUM = 128;
const TRACKS_PER_ROOM = 1;
const LAGS_AT_MOST = 8;
const roomsByInstrument = new Map();
let newest = -1;

function utf8Encode(text) {
  const out = [];
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

function utf8Decode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i];
    const n = b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    let c = n === 1 ? (b < 0x80 ? b : 0xfffd) : b & (0xff >> (n + 1));
    for (let k = 1; k < n; k++) c = (c << 6) | ((bytes[i + k] ?? 0x80) & 63);
    s += String.fromCodePoint(c > 0x10ffff ? 0xfffd : c);
    i += n;
  }
  return s;
}

function isSafeAssetPath(rel) {
  return (
    typeof rel === 'string' &&
    rel.length > 0 &&
    !rel.startsWith('/') &&
    !rel.includes('\\') &&
    !rel.includes('\0') &&
    rel.split('/').every((seg) => seg.length > 0 && seg !== '..')
  );
}

async function createRoom(instrumentId, wasmModule) {
  const entry = globalThis.webInstruments && globalThis.webInstruments[instrumentId];
  if (!entry || entry.abi !== 0x46574901) {
    throw new Error('Instrument worklet registration is missing for ' + instrumentId);
  }
  const mod = await entry.create({
    instantiateWasm(imports, done) {
      const instance = new WebAssembly.Instance(wasmModule, imports);
      done(instance, wasmModule);
      return instance.exports;
    },
  });
  const fn = (name) => {
    const f = mod['_' + name] || mod[name];
    if (typeof f !== 'function') throw new Error(instrumentId + ' missing export ' + name);
    return f;
  };
  const room = {
    instrumentId,
    mod,
    create: fn('wasm_synth_create'),
    destroy: fn('wasm_synth_destroy'),
    stage: fn('wasm_synth_stage_asset'),
    refresh: fn('wasm_synth_refresh_assets'),
    setPoly: fn('wasm_synth_set_polyphony'),
    loadPreset: fn('wasm_synth_load_preset'),
    midi: fn('wasm_synth_midi_event'),
    process32: fn('wasm_synth_process_32'),
    malloc: fn('malloc'),
    free: fn('free'),
    sourceInfoFn: mod._wasm_synth_source_info || mod.wasm_synth_source_info || null,
    lastError: mod._wasm_synth_last_error || mod.wasm_synth_last_error || null,
    block: fn('wasm_synth_get_block_size')(),
    stagedAssets: new Set(),
    tracks: 0,
    broken: false,
  };
  if (!(room.block >= 1 && room.block <= QUANTUM)) {
    throw new Error('Unsupported instrument block size: ' + room.block);
  }
  return room;
}

function readCString(room, ptr) {
  if (!ptr) return '';
  const heap = room.mod.HEAPU8 || new Uint8Array(room.mod.memory.buffer);
  let end = ptr;
  while (heap[end] !== 0) end++;
  return utf8Decode(heap.subarray(ptr, end));
}

function withBytes(room, bytes, f) {
  const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const ptr = room.malloc(Math.max(1, src.length));
  try {
    const heap = room.mod.HEAPU8 || new Uint8Array(room.mod.memory.buffer);
    heap.set(src, ptr);
    return f(ptr, src.length);
  } finally {
    room.free(ptr);
  }
}

async function enterRoom(instrumentId, wasmModule) {
  let pool = roomsByInstrument.get(instrumentId);
  if (!pool) {
    pool = [];
    roomsByInstrument.set(instrumentId, pool);
  }
  for (let i = 0; i < pool.length; i++) {
    const r = pool[i];
    if (!r.broken && r.tracks < TRACKS_PER_ROOM) {
      r.tracks++;
      return r;
    }
  }
  const room = await createRoom(instrumentId, wasmModule);
  room.tracks = 1;
  pool.push(room);
  return room;
}

function leaveRoom(room) {
  if (!room) return;
  room.tracks--;
  const pool = roomsByInstrument.get(room.instrumentId);
  if (pool && (room.tracks <= 0 || room.broken)) {
    const at = pool.indexOf(room);
    if (at >= 0) pool.splice(at, 1);
  }
}

function midiVel(v) {
  const n = Math.round(v * 127);
  return n < 1 ? 1 : n > 127 ? 127 : n;
}

class WasmInstrumentSynthProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.alive = true;
    this.ready = false;
    this.room = null;
    this.handle = 0;
    this.bufL = 0;
    this.bufR = 0;
    this.block = 32;
    this.blockL = new Float32Array(QUANTUM);
    this.blockR = new Float32Array(QUANTUM);
    this.blockPos = QUANTUM;
    this.nextFrame = -1;
    this.lagged = 0;

    this.oneshots = [];
    this.oneshotHead = 0;

    this.prepared = null;
    this.plan = null;
    this.running = false;
    this.anchorFrame = 0;
    this.anchorBeat = 0;
    this.framesPerBeat = sampleRate * 0.5;
    this.lastPlanCycle = -1;
    this.activeKeys = new Int16Array(128);

    this.port.onmessage = ({ data }) => this.receive(data);
    this.pendingMessages = [];
    this.init(processorOptions);
  }

  async init(options) {
    try {
      const { instrumentId, module, presetBytes, assets = [], polyphony = 12 } = options;
      if (typeof instrumentId !== 'string' || !instrumentId) {
        throw new Error('Missing instrumentId in processorOptions');
      }
      const room = await enterRoom(instrumentId, module);
      if (!this.alive) {
        leaveRoom(room);
        return;
      }
      this.room = room;
      this.block = room.block;
      this.blockPos = room.block;

      const handle = room.create(sampleRate);
      if (!handle) {
        const msg = room.lastError ? readCString(room, room.lastError()) : '';
        throw new Error('Could not create ' + instrumentId + ' instance' + (msg ? ': ' + msg : ''));
      }
      this.handle = handle;
      this.bufL = room.malloc(room.block * 4);
      this.bufR = room.malloc(room.block * 4);

      let stagedNew = false;
      for (const asset of assets) {
        if (!asset || !isSafeAssetPath(asset.path) || room.stagedAssets.has(asset.path)) continue;
        const pBytes = utf8Encode(asset.path + '\0');
        const ok = withBytes(room, pBytes, (pPtr) =>
          withBytes(room, asset.bytes, (bPtr, len) => room.stage(pPtr, bPtr, len)),
        );
        if (!ok) throw new Error(instrumentId + ' refused asset ' + asset.path);
        room.stagedAssets.add(asset.path);
        stagedNew = true;
      }
      if (stagedNew) room.refresh(handle);

      room.setPoly(handle, Math.max(1, Math.min(64, polyphony | 0)));

      const okPreset = withBytes(room, presetBytes, (bPtr, len) => room.loadPreset(handle, bPtr, len));
      if (!okPreset) {
        const msg = room.lastError ? readCString(room, room.lastError()) : '';
        throw new Error(instrumentId + ' could not load preset' + (msg ? ': ' + msg : ''));
      }

      const sourceInfo = room.sourceInfoFn ? readCString(room, room.sourceInfoFn()) : null;
      this.ready = true;
      const queued = this.pendingMessages.splice(0);
      for (const m of queued) this.receive(m);
      this.port.postMessage({ type: 'ready', transport: 1, sourceInfo });
    } catch (err) {
      this.close();
      this.port.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  allNotesOff() {
    if (this.room && this.handle && !this.room.broken) {
      this.room.midi(this.handle, 0xb0, 123, 0);
      this.room.midi(this.handle, 0xb0, 120, 0);
    }
    this.activeKeys.fill(0);
  }

  close() {
    this.alive = false;
    this.ready = false;
    if (this.room) {
      const room = this.room;
      this.room = null;
      if (this.handle && !room.broken) {
        try {
          room.midi(this.handle, 0xb0, 123, 0);
          room.midi(this.handle, 0xb0, 120, 0);
          if (this.bufL) room.free(this.bufL);
          if (this.bufR) room.free(this.bufR);
          room.destroy(this.handle);
        } catch {
          room.broken = true;
        }
      }
      this.handle = 0;
      this.bufL = 0;
      this.bufR = 0;
      leaveRoom(room);
    }
  }

  receive(data) {
    if (!data || typeof data !== 'object') return;
    if (data.type === 'dispose') {
      this.oneshots.length = 0;
      this.oneshotHead = 0;
      this.plan = null;
      this.prepared = null;
      this.running = false;
      this.close();
      return;
    }
    if (!this.ready) {
      if (this.alive) this.pendingMessages.push(data);
      return;
    }
    if (data.type === 'notes') {
      const incoming = Array.isArray(data.notes) ? data.notes : [];
      const pending = this.oneshots.slice(this.oneshotHead);
      for (const note of incoming) {
        if (pending.length >= 2048) break;
        const { key, velocity, frame, end } = note;
        if (
          !Number.isInteger(key) || key < 0 || key > 127 ||
          !(velocity > 0 && velocity <= 1) ||
          !Number.isSafeInteger(frame) || frame < 0 ||
          !Number.isSafeInteger(end) || end <= frame
        ) continue;
        pending.push({ frame, status: 0x90, d1: key, d2: midiVel(velocity) });
        pending.push({ frame: end, status: 0x80, d1: key, d2: 0 });
      }
      pending.sort((a, b) => a.frame - b.frame || (a.status === 0x80 ? -1 : 1));
      this.oneshots = pending;
      this.oneshotHead = 0;
    } else if (data.type === 'plan') {
      const { bpm, barBeats, loopBeats, notes, revision } = data;
      const safeBar = bpm > 0 && barBeats > 0 ? barBeats : 4;
      let maxEnd = 0;
      const valid = [];
      for (const n of Array.isArray(notes) ? notes : []) {
        const key = Math.round(n.pitch);
        const startBeat = Number(n.startBeat);
        const dur = Number(n.durationBeats);
        const vel = Number(n.velocity);
        if (key < 0 || key > 127 || !(dur > 0) || !Number.isFinite(startBeat) || startBeat < 0) continue;
        const v = Number.isFinite(vel) ? Math.min(1, Math.max(0.01, vel)) : 0.8;
        valid.push({ key, vel: midiVel(v), startBeat, endBeat: startBeat + dur });
        if (startBeat + dur > maxEnd) maxEnd = startBeat + dur;
      }
      const computedLoop = loopBeats > 0 ? loopBeats : Math.max(safeBar, Math.ceil(Math.max(maxEnd, safeBar) / safeBar) * safeBar);
      const events = [];
      for (const n of valid) {
        if (n.startBeat >= computedLoop) continue;
        events.push({ beat: n.startBeat, status: 0x90, d1: n.key, d2: n.vel });
        const clampedEnd = Math.min(computedLoop - 1e-4, n.endBeat);
        if (clampedEnd > n.startBeat) {
          events.push({ beat: clampedEnd, status: 0x80, d1: n.key, d2: 0 });
        }
      }
      events.sort((a, b) => a.beat - b.beat || (a.status === 0x80 ? -1 : 1));
      this.prepared = {
        revision,
        bpm: bpm > 0 ? bpm : 120,
        loopBeats: computedLoop,
        events,
      };
      this.port.postMessage({ type: 'prepared', revision, ok: true });
    } else if (data.type === 'launch' && this.prepared && this.prepared.revision === data.revision) {
      const nextPlan = this.prepared;
      this.prepared = null;
      if (!data.tempoOnly) {
        this.allNotesOff();
      }
      this.plan = nextPlan;
      this.anchorFrame = data.frame;
      this.anchorBeat = Number.isFinite(data.beat) ? data.beat : 0;
      this.framesPerBeat = (sampleRate * 60) / nextPlan.bpm;
      this.lastPlanCycle = -1;
      this.running = true;
      if (currentFrame > data.frame) {
        this.port.postMessage({ type: 'late', frames: currentFrame - data.frame });
      }
    } else if (data.type === 'reset') {
      this.oneshots.length = 0;
      this.oneshotHead = 0;
      this.plan = null;
      this.prepared = null;
      this.running = false;
      this.allNotesOff();
    }
  }

  place() {
    let frame = currentFrame;
    const expected = this.nextFrame < 0 && newest - frame <= LAGS_AT_MOST * QUANTUM ? newest : this.nextFrame;
    if (expected > frame) {
      if (this.lagged === LAGS_AT_MOST) return -1;
      this.lagged++;
      frame = expected;
    } else {
      this.lagged = 0;
    }
    this.nextFrame = frame + QUANTUM;
    newest = frame;
    return frame;
  }

  deliverPlanEvents(blockStart, blockEnd) {
    const plan = this.plan;
    if (!this.running || !plan || plan.events.length === 0) return;
    if (blockEnd <= this.anchorFrame) return;
    const fpb = this.framesPerBeat;
    const loopBeats = plan.loopBeats;
    const loopFrames = loopBeats * fpb;
    if (!(loopFrames > 0)) return;

    const relStart = Math.max(0, blockStart - this.anchorFrame);
    const relEnd = blockEnd - this.anchorFrame;
    const startCycle = Math.floor((this.anchorBeat * fpb + relStart) / loopFrames);
    const endCycle = Math.floor((this.anchorBeat * fpb + relEnd - 1) / loopFrames);
    const events = plan.events;
    const room = this.room;
    const handle = this.handle;

    for (let cycle = startCycle; cycle <= endCycle; cycle++) {
      const cycleStartFrame = this.anchorFrame + (cycle * loopFrames - this.anchorBeat * fpb);
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const f = cycleStartFrame + ev.beat * fpb;
        if (f >= blockStart && f < blockEnd && f >= this.anchorFrame) {
          room.midi(handle, ev.status, ev.d1, ev.d2);
        }
      }
    }
  }

  deliverOneshots(blockEnd) {
    const room = this.room;
    const handle = this.handle;
    while (this.oneshotHead < this.oneshots.length) {
      const ev = this.oneshots[this.oneshotHead];
      if (ev.frame >= blockEnd) break;
      room.midi(handle, ev.status, ev.d1, ev.d2);
      this.oneshotHead++;
    }
  }

  process(_, outputs) {
    if (!this.alive) return false;
    const output = outputs[0];
    if (!output || output.length < 2) return true;
    const left = output[0];
    const right = output[1];
    const frames = left.length;
    if (!this.ready || !this.room || !this.handle || this.room.broken) {
      left.fill(0);
      right.fill(0);
      return this.alive;
    }

    const baseFrame = this.place();
    if (baseFrame < 0) {
      left.fill(0);
      right.fill(0);
      return true;
    }

    const room = this.room;
    const handle = this.handle;
    const len = this.block;
    const bL = this.blockL;
    const bR = this.blockR;
    let i = 0;
    while (i < frames) {
      if (this.blockPos >= len) {
        const blockStart = baseFrame + i;
        const blockEnd = blockStart + len;
        try {
          this.deliverOneshots(blockEnd);
          this.deliverPlanEvents(blockStart, blockEnd);
          room.process32(handle, this.bufL, this.bufR);
        } catch {
          room.broken = true;
          left.fill(0, i);
          right.fill(0, i);
          this.port.postMessage({ type: 'transport-error' });
          this.alive = false;
          return false;
        }
        const heap = room.mod.HEAPF32 || new Float32Array(room.mod.memory.buffer);
        const lOff = this.bufL >> 2;
        const rOff = this.bufR >> 2;
        for (let k = 0; k < len; k++) {
          const a = heap[lOff + k];
          const b = heap[rOff + k];
          bL[k] = Number.isFinite(a) ? a : 0;
          bR[k] = Number.isFinite(b) ? b : 0;
        }
        this.blockPos = 0;
      }
      const take = Math.min(len - this.blockPos, frames - i);
      for (let k = 0; k < take; k++) {
        left[i + k] = bL[this.blockPos + k];
        right[i + k] = bR[this.blockPos + k];
      }
      this.blockPos += take;
      i += take;
    }
    return true;
  }
}

registerProcessor('wasm-instrument-synth', WasmInstrumentSynthProcessor);

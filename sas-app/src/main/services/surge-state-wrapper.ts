/**
 * Surge XT patch stream ⇄ the legacy engine <PLUGIN> state conversion.
 *
 * TypeScript port of sas-patch-service/sps/{wrapper,fxp}.py — the layout was
 * reverse-engineered from real bundled presets and byte-round-trip-verified there
 * (see sas-patch-service/eval/FINDINGS.md, "wrapper ⇄ fxp equivalence").
 *
 * Nesting of a bundled/applied Surge preset state:
 *
 *   std-base64                                   (JSON preset value / DB blob)
 *    └─ <PLUGIN type="vst" uniqueId="190e4fbd" ... state="..."/>     (the legacy engine)
 *        └─ state attr: MemoryBlock "dot-base64" → bytes:
 *            'VC2!' + u32LE xmlLen + XML + NUL     (copyXmlToBinary; the
 *             stored length EXCLUDES the trailing NUL)
 *             └─ <VST3PluginState><IComponent>dot-base64</IComponent>...
 *                 └─ IComponent bytes == Surge's native 'sub3' patch stream,
 *                    byte-identical to an .fxp file's chunk (after its 60-byte
 *                    big-endian VST2 FXP header).
 *
 * This lets the client turn any .fxp on disk (e.g. the user's installed Surge XT
 * library) into a state blob applicable through the existing
 * engine.setPluginState path — and back.
 */

// ---- MemoryBlock "dot-base64" (NOT RFC 4648: custom alphabet, LSB-first) ----

const MEMORY_BLOCK_B64_TABLE = '.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+';
const MEMORY_BLOCK_B64_REVERSE: Map<string, number> = new Map(
  [...MEMORY_BLOCK_B64_TABLE].map((c, i) => [c, i]),
);

export function memoryBlockB64Decode(encoded: string): Buffer {
  const dot = encoded.indexOf('.');
  if (dot < 1) {
    throw new Error('not a MemoryBlock base64 string (no size prefix)');
  }
  const size = parseInt(encoded.slice(0, dot), 10);
  if (!Number.isFinite(size) || size < 0) {
    throw new Error(`bad MemoryBlock base64 size prefix: ${encoded.slice(0, dot)}`);
  }
  const out = Buffer.alloc(size);
  let pos = 0;
  for (let i = dot + 1; i < encoded.length; i++) {
    const v = MEMORY_BLOCK_B64_REVERSE.get(encoded[i]);
    if (v === undefined) continue; // the format ignores unknown chars
    const byte = pos >> 3;
    const bit = pos & 7;
    if (byte < size) {
      out[byte] |= (v << bit) & 0xff;
      if (bit > 2 && byte + 1 < size) {
        out[byte + 1] |= v >> (8 - bit);
      }
    }
    pos += 6;
  }
  return out;
}

export function memoryBlockB64Encode(data: Buffer): string {
  const n = data.length;
  const numChars = Math.ceil((n * 8) / 6);
  const chars = new Array<string>(numChars);
  for (let i = 0; i < numChars; i++) {
    const bitPos = i * 6;
    const byte = bitPos >> 3;
    const startBit = bitPos & 7;
    let bits = data[byte] >> startBit;
    if (startBit > 2 && byte + 1 < n) {
      bits |= data[byte + 1] << (8 - startBit);
    }
    chars[i] = MEMORY_BLOCK_B64_TABLE[bits & 63];
  }
  return `${n}.${chars.join('')}`;
}

// ---- Surge .fxp container (big-endian VST2 FXP, opaque-chunk program) ----------

const FXP_HEADER_SIZE = 60;
const CHUNK_MAGIC = 'CcnK';
const FX_MAGIC = 'FPCh';
const FX_ID = 'cjs3';

export interface FxpFile {
  chunk: Buffer; // Surge native 'sub3' patch stream
  name: string;
}

export function parseFxp(data: Buffer): FxpFile {
  if (data.length < FXP_HEADER_SIZE) {
    throw new Error('file too small for an fxp header');
  }
  if (data.toString('latin1', 0, 4) !== CHUNK_MAGIC) {
    throw new Error('bad fxp chunkMagic');
  }
  if (data.toString('latin1', 8, 12) !== FX_MAGIC) {
    throw new Error('not an opaque-chunk fxp');
  }
  if (data.toString('latin1', 16, 20) !== FX_ID) {
    throw new Error('not a Surge patch (fxID mismatch)');
  }
  const name = data.toString('utf8', 28, 56).replace(/\0+$/, '');
  const chunkSize = data.readInt32BE(56);
  const chunk = data.subarray(FXP_HEADER_SIZE, FXP_HEADER_SIZE + chunkSize);
  if (chunk.length !== chunkSize) {
    throw new Error(`truncated fxp chunk: header claims ${chunkSize}, got ${chunk.length}`);
  }
  return { chunk: Buffer.from(chunk), name };
}

export function buildFxp(chunk: Buffer, name: string): Buffer {
  const header = Buffer.alloc(FXP_HEADER_SIZE);
  header.write(CHUNK_MAGIC, 0, 'latin1');
  header.writeInt32BE(FXP_HEADER_SIZE - 8 + chunk.length, 4); // bytes after byteSize field
  header.write(FX_MAGIC, 8, 'latin1');
  header.writeInt32BE(1, 12); // version
  header.write(FX_ID, 16, 'latin1');
  header.writeInt32BE(1, 20); // fxVersion
  header.writeInt32BE(1, 24); // numPrograms
  header.write(name.slice(0, 28), 28, 'utf8');
  header.writeInt32BE(chunk.length, 56);
  return Buffer.concat([header, chunk]);
}

// ---- copyXmlToBinary container ('VC2!') ----------------------------------------

const VC2_MAGIC = 'VC2!';
const XML_DECL = '<?xml version="1.0" encoding="UTF-8"?>';

/** VC2! container → IComponent bytes (Surge's 'sub3' stream). */
export function unwrapVst3State(state: Buffer): Buffer {
  if (state.toString('latin1', 0, 4) !== VC2_MAGIC) {
    throw new Error('not a copyXmlToBinary block (VC2! magic missing)');
  }
  const xmlLen = state.readUInt32LE(4);
  const xmlText = state.toString('utf8', 8, 8 + xmlLen).replace(/\0+$/, '');
  const m = xmlText.match(/<IComponent>\s*([^<]+?)\s*<\/IComponent>/);
  if (!m) {
    throw new Error('no <IComponent> payload in VST3PluginState');
  }
  return memoryBlockB64Decode(m[1]);
}

/** Surge 'sub3' stream → VC2! container (what the hosting layer restores from).
 * Mirrors AudioProcessor::copyXmlToBinary exactly: single-line XML,
 * stored length EXCLUDES the trailing NUL. */
export function wrapVst3State(chunk: Buffer): Buffer {
  const xmlText =
    `${XML_DECL} <VST3PluginState><IComponent>${memoryBlockB64Encode(chunk)}</IComponent></VST3PluginState>`;
  const xmlBytes = Buffer.from(xmlText, 'utf8');
  const out = Buffer.alloc(8 + xmlBytes.length + 1);
  out.write(VC2_MAGIC, 0, 'latin1');
  out.writeUInt32LE(xmlBytes.length, 4);
  xmlBytes.copy(out, 8);
  return out;
}

// ---- the legacy engine <PLUGIN> element (the shape engine.setPluginState applies) ------

/** Attributes observed on every bundled preset. The filename is cosmetic for the
 * apply path (PluginManager resolves the plugin by track/index and only reads the
 * state attribute), so the mac path is inert on Windows. */
export const DEFAULT_PLUGIN_ATTRS: Readonly<Record<string, string>> = {
  type: 'vst',
  uniqueId: '190e4fbd',
  filename: '/Library/Audio/Plug-Ins/VST3/Surge XT.vst3',
  name: 'Surge XT',
  manufacturer: 'Surge Synth Team',
  enabled: '1',
};

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Surge patch stream → the standard-base64 <PLUGIN> XML string the client applies
 * verbatim via engine.setPluginState (identical shape to bundled preset values). */
export function encodePluginStateB64(
  chunk: Buffer,
  attrs?: Record<string, string>,
): string {
  const merged = { ...DEFAULT_PLUGIN_ATTRS, ...attrs };
  const attrText = Object.entries(merged)
    .map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`)
    .join(' ');
  const stateAttr = memoryBlockB64Encode(wrapVst3State(chunk));
  const xml = `${XML_DECL}\n\n<PLUGIN ${attrText} state="${stateAttr}"/>`;
  return Buffer.from(xml, 'utf8').toString('base64');
}

/** Bundled-preset value / DB preset_state blob → Surge patch stream. */
export function decodePluginStateB64(pluginB64: string): Buffer {
  const xml = Buffer.from(pluginB64, 'base64').toString('utf8');
  const m = xml.match(/\bstate="([^"]+)"/);
  if (!m) {
    throw new Error('<PLUGIN> element has no state attribute');
  }
  return unwrapVst3State(memoryBlockB64Decode(m[1]));
}

// ---- Surge native patch stream metadata ('sub3' header + patch XML) ------------

export interface SurgePatchMeta {
  name: string;
  category: string;
  author: string;
  revision: number | null;
}

/** Extract display metadata from a Surge patch stream ('sub3' + xmlsize + XML + wt).
 * Regex-based on the machine-generated XML — mirrors sps/wrapper.py. */
export function parsePatchMeta(chunk: Buffer): SurgePatchMeta {
  let stream = chunk;
  if (stream.toString('latin1', 0, 4) !== 'sub3') {
    const idx = stream.indexOf(Buffer.from('sub3', 'latin1'));
    if (idx < 0) throw new Error("no 'sub3' magic in patch stream");
    stream = stream.subarray(idx);
  }
  let xmlSize = stream.readInt32LE(4);
  const xmlStart = stream.indexOf(Buffer.from('<?xml', 'latin1'));
  if (xmlStart < 0 || xmlStart > 4096) {
    throw new Error('no XML document found in patch stream');
  }
  if (!(xmlSize > 0 && xmlSize <= stream.length - xmlStart)) {
    xmlSize = stream.length - xmlStart;
  }
  const xml = stream.toString('utf8', xmlStart, xmlStart + xmlSize);
  const metaTag = xml.match(/<meta\b[^>]*>/);
  const attr = (name: string): string => {
    const m = metaTag?.[0].match(new RegExp(`\\b${name}="([^"]*)"`));
    return m ? unescapeXml(m[1]) : '';
  };
  const rev = xml.match(/<patch[^>]*\brevision="(\d+)"/);
  return {
    name: attr('name'),
    category: attr('category'),
    author: attr('author'),
    revision: rev ? parseInt(rev[1], 10) : null,
  };
}

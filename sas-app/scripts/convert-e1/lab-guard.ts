/**
 * S-615 (D-452 / D-471): the ONE guard for every lab Edit copy E1 writes (corpus.ts, synthetic.ts). A copy names no
 * path outside the run's own folder: checked on the bytes written, before the copy takes its final name.
 *
 * The Edit XML subset reader (parseXml) lives here so the guard and the lab edit-json reader parse the same way (both
 * quote styles, entities decoded).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (all: string, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? all;
  });
}

export interface Node {
  name: string;
  attrs: Record<string, string>;
  children: Node[];
}

/** Parse elements and attributes (comments, PIs, CDATA and text skipped). Throws on a malformed document. */
export function parseXml(xml: string): Node {
  const root: Node = { name: '#root', attrs: {}, children: [] };
  const stack: Node[] = [root];
  let i = 0;
  const attrRe = /\s*([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/y;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    // S-615 r3 (A2): an unterminated PI, comment or CDATA throws (indexOf -1 would restart the scan: a loop forever)
    const skip = (open: string, close: string): boolean => {
      if (!xml.startsWith(open, lt)) return false;
      const end = xml.indexOf(close, lt + open.length);
      if (end < 0) throw new Error(`an unterminated ${open}`);
      i = end + close.length;
      return true;
    };
    if (skip('<?', '?>') || skip('<!--', '-->') || skip('<![CDATA[', ']]>')) continue;
    if (xml.startsWith('<!', lt)) throw new Error('a DOCTYPE or declaration is refused');
    if (xml[lt + 1] === '/') {
      const gt = xml.indexOf('>', lt);
      const name = xml.slice(lt + 2, gt).trim();
      const top = stack.pop();
      if (!top || top.name !== name) throw new Error(`mismatched </${name}>`);
      i = gt + 1;
      continue;
    }
    const nameEnd = /[\s/>]/g;
    nameEnd.lastIndex = lt + 1;
    const nm = nameEnd.exec(xml);
    if (!nm) throw new Error('an unterminated element');
    const node: Node = { name: xml.slice(lt + 1, nm.index), attrs: {}, children: [] };
    let j = nm.index;
    for (;;) {
      attrRe.lastIndex = j;
      const a = attrRe.exec(xml);
      if (!a) break;
      node.attrs[a[1] as string] = decodeEntities(a[3] ?? a[4] ?? '');
      j = attrRe.lastIndex;
    }
    while (/\s/.test(xml[j] ?? '')) j++;
    (stack[stack.length - 1] as Node).children.push(node);
    if (xml.startsWith('/>', j)) i = j + 2;
    else if (xml[j] === '>') {
      stack.push(node);
      i = j + 1;
    } else throw new Error(`a malformed element <${node.name}>`);
  }
  if (stack.length !== 1) throw new Error('unclosed elements at the end');
  return root;
}

/** A v1 Edit names its VST3/AU bundles by their system path: those are the machine's plug-ins, not Steve's data. */
export const PLUGIN_BUNDLE_DIR = '/Library/Audio/Plug-Ins/';

/** The real home from the password database: `$HOME` is the LAB home inside a lab process, so never read it here. */
export function realHome(): string {
  return os.userInfo().homedir;
}

/** A `..` path segment anywhere in a value (refused outright: it can climb out of any prefix). */
const DOTDOT = /(^|[/\\])\.\.([/\\]|$)/;

/**
 * S-615 r3 (A1): is the path that starts at `v[i]` (up to whitespace or a quote) inside `<labDir>/`? Normalised first
 * (`/./`, `//`), and any `..` segment fails it, so `<labDir>/../../Desktop/x` is outside.
 */
function insideAt(v: string, i: number, labDir: string): boolean {
  const token = v.slice(i).split(/[\s"'<>]/)[0] as string;
  if (DOTDOT.test(token)) return false;
  return path.posix.normalize(token).startsWith(`${labDir}/`);
}

/** Every occurrence of `needle` in `v` that is not the start of a path inside `<labDir>/` (embedded ones too). */
function strayAt(v: string, needle: string, labDir: string): boolean {
  if (needle.length < 2) return false;
  for (let i = v.indexOf(needle); i >= 0; i = v.indexOf(needle, i + 1)) {
    if (!insideAt(v, i, labDir)) return true;
  }
  return false;
}

/**
 * Every value in the Edit text that names a path outside `labDir`, as `element@attr=value` (document order), then
 * `text=...` for what the attribute walk cannot see (text, comments, CDATA: the whole entity-decoded document):
 *   - an attribute value that is absolute (`/...`), `~...` or `file:` and is not inside `<labDir>/` once normalised, or
 *     holds a `..` segment (S-615 r3, A1);
 *   - any `/Users/` or real-home mention (embedded too) that is not the start of `<labDir>/`.
 * Attributes are read with both quote styles. The one exception: a PLUGIN `filename` under /Library/Audio/Plug-Ins
 * (a system plug-in bundle, no `..`). `home` defaults to the real home (realHome), never `$HOME`.
 */
export function pathsOutside(xml: string, labDir: string, home: string = realHome()): string[] {
  const out: string[] = [];
  const stray = (v: string): boolean => strayAt(v, '/Users/', labDir) || strayAt(v, home, labDir);
  const walk = (n: Node): void => {
    for (const c of n.children) {
      for (const [attr, v] of Object.entries(c.attrs)) {
        const absolute = v.startsWith('/') || v.startsWith('~') || /^file:/i.test(v);
        const bundle = c.name === 'PLUGIN' && attr === 'filename' && v.startsWith(PLUGIN_BUNDLE_DIR) && !v.includes('..');
        if (bundle && !stray(v)) continue;
        if ((absolute && (DOTDOT.test(v) || !path.posix.normalize(v).startsWith(`${labDir}/`))) || stray(v)) out.push(`${c.name}@${attr}=${v}`);
      }
      walk(c);
    }
  };
  walk(parseXml(xml));
  const text = decodeEntities(xml);
  for (const needle of ['/Users/', home]) {
    if (needle.length < 2) continue;
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
      if (insideAt(text, i, labDir)) continue;
      const found = text.slice(i, i + 120).split(/[\s"'<>]/)[0] as string;
      if (!out.some((o) => o.includes(found))) out.push(`text=${found}`);
    }
  }
  return out;
}

/**
 * Write a lab Edit copy so that its final name only ever holds guarded bytes: the text goes to a hidden temp name in
 * the same folder, is read back and checked (pathsOutside), then renamed into place; on any finding the temp file is
 * removed and this throws (nothing at `dest`, so a stage B0 can never read a half-guarded copy).
 */
export function writeGuardedCopy(dest: string, xml: string, labDir: string, home: string = realHome()): void {
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.guarding-${process.pid}`);
  fs.writeFileSync(tmp, xml, { flag: 'wx', mode: 0o600 });
  try {
    const outside = pathsOutside(fs.readFileSync(tmp, 'utf8'), labDir, home);
    if (outside.length > 0) throw new Error(`the lab Edit copy still names ${outside.length} path(s) outside the lab, e.g. ${outside.slice(0, 3).join('; ')}`);
    fs.renameSync(tmp, dest);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

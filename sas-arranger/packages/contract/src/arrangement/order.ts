/**
 * Fractional order keys for the timeline (plan §1.3): a reorder is ONE key
 * change, and keys minted concurrently on two devices merge deterministically.
 *
 * The key format is the well-known base-62 "fractional indexing" scheme
 * (David Greenspan, "Implementing Fractional Indexing"; rocicorp's
 * fractional-indexing): an integer part whose head letter encodes its length
 * ('a0' … 'az', 'b00' …; 'Z…' below 'a0'), then an optional fraction that
 * never ends in '0'. Keys compare with plain code-unit order (`<`), never
 * localeCompare. Two concurrent inserts into the same gap can mint the SAME
 * key: `compareInstances` breaks that tie on the instance id, and
 * `keyForIndex` respaces a colliding group before placing between its members.
 */
import type { ArrangementDoc, Instance, InstanceId, MoveInstanceOp } from './types';

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ZERO = DIGITS[0];
const SMALLEST_INTEGER = 'A' + ZERO.repeat(26);

function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2;
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2;
  throw new RangeError(`invalid order key head: ${head}`);
}

function integerPart(key: string): string {
  const length = integerLength(key[0]);
  if (length > key.length) throw new RangeError(`invalid order key: ${key}`);
  return key.slice(0, length);
}

function assertKey(key: string): void {
  if (key === SMALLEST_INTEGER) throw new RangeError(`invalid order key: ${key}`);
  const int = integerPart(key);
  for (const ch of key) {
    if (!DIGITS.includes(ch)) throw new RangeError(`invalid order key: ${key}`);
  }
  const fraction = key.slice(int.length);
  if (fraction.endsWith(ZERO)) throw new RangeError(`invalid order key: ${key}`);
}

/** True when `key` is a well-formed order key. */
export function isValidOrderKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0) return false;
  try {
    assertKey(key);
    return true;
  } catch {
    return false;
  }
}

/** A fraction strictly between `a` and `b` (digit strings, `b` null = +∞). */
function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) throw new RangeError(`${a} >= ${b}`);
  if (a.endsWith(ZERO) || (b !== null && b.endsWith(ZERO))) {
    throw new RangeError('trailing zero');
  }
  if (b !== null) {
    // Strip the longest common prefix, reading a missing digit of `a` as 0.
    let n = 0;
    while ((a[n] ?? ZERO) === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a ? DIGITS.indexOf(a[0]) : 0;
  const digitB = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (digitB - digitA > 1) return DIGITS[Math.round(0.5 * (digitA + digitB))];
  // The first digits are consecutive.
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[digitA] + midpoint(a.slice(1), null);
}

function incrementInteger(x: string): string | null {
  const [head, ...digits] = x.split('');
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) + 1;
    if (d === DIGITS.length) {
      digits[i] = ZERO;
    } else {
      digits[i] = DIGITS[d];
      carry = false;
    }
  }
  if (!carry) return head + digits.join('');
  if (head === 'Z') return 'a' + ZERO;
  if (head === 'z') return null;
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  if (next > 'a') digits.push(ZERO);
  else digits.pop();
  return next + digits.join('');
}

function decrementInteger(x: string): string | null {
  const [head, ...digits] = x.split('');
  let borrow = true;
  for (let i = digits.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) - 1;
    if (d === -1) {
      digits[i] = DIGITS[DIGITS.length - 1];
    } else {
      digits[i] = DIGITS[d];
      borrow = false;
    }
  }
  if (!borrow) return head + digits.join('');
  if (head === 'a') return 'Z' + DIGITS[DIGITS.length - 1];
  if (head === 'A') return null;
  const next = String.fromCharCode(head.charCodeAt(0) - 1);
  if (next < 'Z') digits.push(DIGITS[DIGITS.length - 1]);
  else digits.pop();
  return next + digits.join('');
}

/**
 * A key strictly between `a` and `b` (null = open end): `keyBetween(null,
 * null)` is 'a0'. Deterministic. Throws RangeError when a ≥ b or a key is
 * malformed — for neighbours that COLLIDE (equal keys) use `keyForIndex`.
 */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null) assertKey(a);
  if (b !== null) assertKey(b);
  if (a !== null && b !== null && a >= b) throw new RangeError(`${a} >= ${b}`);
  if (a === null) {
    if (b === null) return 'a' + ZERO;
    const ib = integerPart(b);
    const fb = b.slice(ib.length);
    if (ib === SMALLEST_INTEGER) return ib + midpoint('', fb);
    if (ib < b) return ib;
    const lower = decrementInteger(ib);
    if (lower === null) throw new RangeError('cannot decrement any more');
    return lower;
  }
  if (b === null) {
    const ia = integerPart(a);
    const fa = a.slice(ia.length);
    const higher = incrementInteger(ia);
    return higher === null ? ia + midpoint(fa, null) : higher;
  }
  const ia = integerPart(a);
  const fa = a.slice(ia.length);
  const ib = integerPart(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb);
  const higher = incrementInteger(ia);
  if (higher === null) throw new RangeError('cannot increment any more');
  if (higher < b) return higher;
  return ia + midpoint(fa, null);
}

/** `n` ascending keys strictly between `a` and `b`, spread evenly (deterministic). */
export function keysBetween(a: string | null, b: string | null, n: number): string[] {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`invalid key count: ${n}`);
  if (n === 0) return [];
  if (n === 1) return [keyBetween(a, b)];
  if (b === null) {
    let c = keyBetween(a, b);
    const out = [c];
    for (let i = 0; i < n - 1; i++) {
      c = keyBetween(c, b);
      out.push(c);
    }
    return out;
  }
  if (a === null) {
    let c = keyBetween(a, b);
    const out = [c];
    for (let i = 0; i < n - 1; i++) {
      c = keyBetween(a, c);
      out.push(c);
    }
    return out.reverse();
  }
  const mid = Math.floor(n / 2);
  const c = keyBetween(a, b);
  return [...keysBetween(a, c, mid), c, ...keysBetween(c, b, n - mid - 1)];
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Timeline order: orderKey, then instance id (the concurrent-collision tie-break). */
export function compareInstances(
  a: Pick<Instance, 'orderKey' | 'id'>,
  b: Pick<Instance, 'orderKey' | 'id'>
): number {
  return codeUnitCompare(a.orderKey, b.orderKey) || codeUnitCompare(a.id, b.id);
}

/** The instances in timeline order. */
export function orderedInstances(doc: Pick<ArrangementDoc, 'instances'>): Instance[] {
  return Object.values(doc.instances).sort(compareInstances);
}

/**
 * The key that places an instance at `index` of the current order (0 = first,
 * length = last), with `exclude` left out (the instance being moved). When
 * the neighbours at that gap share a key (a concurrent-insert collision),
 * `respace` holds the move_instance ops that first give the colliding group
 * distinct keys (same order); apply them before the insert/move.
 */
export function keyForIndex(
  doc: Pick<ArrangementDoc, 'instances'>,
  index: number,
  opts: { exclude?: InstanceId } = {}
): { orderKey: string; respace: MoveInstanceOp[] } {
  const list = orderedInstances(doc).filter((inst) => inst.id !== opts.exclude);
  const at = Math.max(0, Math.min(Math.trunc(index), list.length));
  const prev = at > 0 ? list[at - 1] : null;
  const next = at < list.length ? list[at] : null;
  if (!prev || !next || prev.orderKey < next.orderKey) {
    return { orderKey: keyBetween(prev?.orderKey ?? null, next?.orderKey ?? null), respace: [] };
  }
  // prev and next collide: re-key the whole group between its outer neighbours.
  const key = prev.orderKey;
  let first = at - 1;
  while (first > 0 && list[first - 1].orderKey === key) first--;
  let last = at;
  while (last < list.length - 1 && list[last + 1].orderKey === key) last++;
  const lower = first > 0 ? list[first - 1].orderKey : null;
  const upper = last < list.length - 1 ? list[last + 1].orderKey : null;
  const group = list.slice(first, last + 1);
  const keys = keysBetween(lower, upper, group.length);
  const respace: MoveInstanceOp[] = group.map((inst, i) => ({
    op: 'move_instance',
    instanceId: inst.id,
    orderKey: keys[i],
  }));
  const before = keys[at - 1 - first];
  const after = keys[at - first];
  return { orderKey: keyBetween(before, after), respace };
}

/**
 * `n` order keys for instances placed at `index` of the order that EXCLUDES
 * `exclude`, plus the move_instance ops that first give a colliding gap
 * distinct keys (apply `respace` before the inserts / moves).
 */
export function placementKeys(
  doc: Pick<ArrangementDoc, 'instances'>,
  n: number,
  index: number,
  exclude: ReadonlySet<InstanceId> = new Set()
): { keys: string[]; respace: MoveInstanceOp[] } {
  const instances: Record<InstanceId, Instance> = {} as Record<InstanceId, Instance>;
  for (const inst of Object.values(doc.instances)) if (!exclude.has(inst.id)) instances[inst.id] = inst;
  const { respace } = keyForIndex({ instances }, index);
  for (const move of respace) instances[move.instanceId] = { ...instances[move.instanceId], orderKey: move.orderKey };
  const list = orderedInstances({ instances });
  const at = Math.max(0, Math.min(index, list.length));
  const prev = at > 0 ? list[at - 1].orderKey : null;
  const next = at < list.length ? list[at].orderKey : null;
  return { keys: n === 1 ? [keyBetween(prev, next)] : keysBetween(prev, next, n), respace };
}

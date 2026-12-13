/**
 * The gateway serialises timestamps from `datetime.utcnow()` — naive UTC with
 * NO timezone suffix ("2026-08-08T07:11:15.123456"). `new Date()` reads a
 * bare string like that as LOCAL time, which put the render clock hours off
 * (and negative west of UTC). Pin the zone before parsing.
 */
export function parseServerTime(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(iso);
  const ms = Date.parse(hasZone ? iso : `${iso}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Seconds since a server timestamp, or null when it is unparseable or
 * implausible (clock skew between the user's machine and the gateway must
 * never render as a negative or absurd elapsed time — the UI falls back to
 * counting from when it first saw the draft).
 */
export function elapsedSecondsSince(iso: string | null | undefined, now = Date.now()): number | null {
  const started = parseServerTime(iso);
  if (started === null) return null;
  const seconds = (now - started) / 1000;
  if (seconds < -60 || seconds > 24 * 3600) return null;
  return Math.max(0, seconds);
}

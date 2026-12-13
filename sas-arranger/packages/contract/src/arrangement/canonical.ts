/**
 * The `doc_hash` input (sas-gateway docs/arranger-sync-api.md "doc_hash"):
 * JSON with object keys sorted at every level, no whitespace (`,` / `:`),
 * non-ASCII left unescaped — byte-identical to the gateway's
 * `json.dumps(doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
 * Hash its UTF-8 bytes with SHA-256 using the host's crypto (the browser's
 * `crypto.subtle`, node's `crypto`); this package stays platform-neutral.
 *
 * Only exponent-notation numbers differ between JS and Python (1e-7 vs 1e-07);
 * when a comparison fails, re-read the head doc, never force it.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value);
    return text === undefined ? 'null' : text;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && typeof v !== 'function')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

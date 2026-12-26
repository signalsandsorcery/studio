/**
 * ApiDoor — the outside door's credentials (chat-to-DAW M0, S-387; Surface v1).
 *
 * At boot the app issues a fresh bearer token for the local CLI door and writes it, with the bound port, to the
 * discovery file `api.json` in the runtime folder (shared/paths `getRuntimeDir`: `~/.signals-and-sorcery` on macOS and
 * Windows, `$XDG_RUNTIME_DIR/signals-and-sorcery` on Linux; dir 0700, file 0600; atomic). The `sas` CLIs read it and send
 * `Authorization: Bearer <token>`. A matched token VERIFIES who is calling (its `participantId`); it never changes
 * gating in M0 (mgmt's ruling on D-185): legacy provenance stays header-derived.
 *
 * Auth modes (`SAS_API_AUTH`):
 * - `compat` (default, M0): tokenless and unknown-token requests are served as unverified Actors. An unknown token
 *   gets a warning header instead of a 401 (old clients may send a stale `~/.sas/token`).
 * - `strict`: every `/api/v1/*` request except `/health` needs a known token, else 401.
 *
 * Tokens are kept only as sha256 hashes in memory; the plaintext lives in the discovery file alone, and rotates on
 * every boot. Tests never write the real discovery file: writing is opt-in (`SASApiServer.enableDiscoveryFile`) and the
 * path is overridable (`SAS_API_DISCOVERY_FILE`).
 */
import * as crypto from 'crypto';
import { retryOnBusySync } from '../../shared/retry-fs';
import * as fs from 'fs';
import { getRuntimeDir } from '../../shared/paths';
import * as path from 'path';

export type ApiAuthMode = 'compat' | 'strict';

export interface DoorTokenRecord {
  tokenId: string;
  participantId: string;
  label: string;
  issuedAt: string;
}

export type BearerResolution =
  | { status: 'none' }
  | { status: 'unknown' }
  | { status: 'valid'; record: DoorTokenRecord };

/** The discovery file's shape (version 1). */
export interface ApiDiscoveryFile {
  version: 1;
  url: string;
  host: string;
  port: number;
  token: string;
  tokenId: string;
  participantId: string;
  auth: ApiAuthMode;
  pid: number;
  startedAt: string;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function apiAuthMode(env: NodeJS.ProcessEnv = process.env, bindHost?: string): ApiAuthMode {
  if (bindHost && !isLoopbackHost(bindHost)) return 'strict';
  return String(env.SAS_API_AUTH ?? '').toLowerCase() === 'compat' ? 'compat' : 'strict';
}

export function defaultDiscoveryFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SAS_API_DISCOVERY_FILE;
  if (override && override.trim() !== '') return override;
  return path.join(getRuntimeDir(env), 'api.json');
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time compare of two hex digests of equal length. */
function digestEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Extract the token from an `Authorization` header (`Bearer <token>`, case-insensitive scheme). */
export function parseBearer(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1] : undefined;
}

export class ApiDoor {
  private static instance: ApiDoor | null = null;
  private readonly byHash = new Map<string, DoorTokenRecord>();
  private cliToken: { token: string; record: DoorTokenRecord } | null = null;
  private writtenPath: string | null = null;

  static getInstance(): ApiDoor {
    if (!ApiDoor.instance) ApiDoor.instance = new ApiDoor();
    return ApiDoor.instance;
  }

  /** Test seam. */
  static resetForTests(): ApiDoor {
    ApiDoor.instance = new ApiDoor();
    return ApiDoor.instance;
  }

  /** Issue a token for a participant. Returns the plaintext once; only its hash is kept. */
  issueToken(opts: { participantId: string; label: string }): { token: string; record: DoorTokenRecord } {
    const token = `sas_${crypto.randomBytes(32).toString('base64url')}`;
    const record: DoorTokenRecord = {
      tokenId: crypto.randomBytes(6).toString('hex'),
      participantId: opts.participantId,
      label: opts.label,
      issuedAt: new Date().toISOString(),
    };
    this.byHash.set(hashToken(token), record);
    return { token, record };
  }

  revoke(tokenId: string): boolean {
    for (const [hash, rec] of this.byHash) {
      if (rec.tokenId === tokenId) {
        this.byHash.delete(hash);
        return true;
      }
    }
    return false;
  }

  /** The local CLI door's token, issued on first use (one per boot). */
  ensureCliToken(): { token: string; record: DoorTokenRecord } {
    if (!this.cliToken) {
      const issued = this.issueToken({ participantId: 'local:cli-door', label: 'local CLI door (api.json)' });
      this.cliToken = issued;
    }
    return this.cliToken;
  }

  resolveBearer(authorizationHeader: string | undefined): BearerResolution {
    const token = parseBearer(authorizationHeader);
    if (token === undefined) return { status: 'none' };
    const digest = hashToken(token);
    for (const [hash, record] of this.byHash) {
      if (digestEquals(hash, digest)) return { status: 'valid', record };
    }
    return { status: 'unknown' };
  }

  /**
   * Write the discovery file for the bound port (atomic tmp + rename; dir 0700, file 0600). Returns the path.
   * Throws on I/O failure — the caller logs it; the door still works for callers that already know the token.
   */
  writeDiscoveryFile(opts: { host: string; port: number; filePath?: string; env?: NodeJS.ProcessEnv }): string {
    const env = opts.env ?? process.env;
    const filePath = opts.filePath ?? defaultDiscoveryFilePath(env);
    const { token, record } = this.ensureCliToken();
    const urlHost = opts.host === '0.0.0.0' || opts.host === '::' ? '127.0.0.1' : opts.host;
    const data: ApiDiscoveryFile = {
      version: 1,
      url: `http://${urlHost}:${opts.port}`,
      host: urlHost,
      port: opts.port,
      token,
      tokenId: record.tokenId,
      participantId: record.participantId,
      auth: apiAuthMode(env),
      pid: process.pid,
      startedAt: record.issuedAt,
    };
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Linux: the runtime folder is this app's alone (0700), even when it existed before. Only that folder: an
    // overridden path's parent (SAS_API_DISCOVERY_FILE) is never narrowed.
    if (process.platform === 'linux' && path.resolve(dir) === path.resolve(getRuntimeDir(env))) fs.chmodSync(dir, 0o700);
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    retryOnBusySync(() => fs.renameSync(tmp, filePath));
    this.writtenPath = filePath;
    return filePath;
  }

  /** Remove the discovery file this process wrote, only if it still names this process. Never throws. */
  removeDiscoveryFile(): void {
    const p = this.writtenPath;
    if (!p) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { pid?: unknown };
      if (parsed.pid === process.pid) fs.unlinkSync(p);
    } catch {
      /* best effort */
    }
    this.writtenPath = null;
  }
}

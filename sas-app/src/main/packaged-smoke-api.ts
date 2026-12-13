/** Exact-byte authentication boundary for the two smoke HTTP endpoints only. */
import type { IncomingMessage, ServerResponse } from 'http';
import type { Request, Response, NextFunction } from 'express';
import type { SmokeProofSession } from './packaged-smoke-proof-session';

export interface SmokeApiIntegration {
  proof: SmokeProofSession;
  /** Bootstrap must supply the reviewed synthetic tool/path/payload admission policy. */
  assertToolRequest: (body: unknown) => void;
  observeToolResult: (action: string, result: unknown) => void;
  fatal: (error: unknown) => void;
}
export function smokeApiBoundary(integration: SmokeApiIntegration): {
  verify: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;
  handle: (req: Request, res: Response, next: NextFunction) => void;
  parseError: (error: unknown, req: Request, res: Response, next: NextFunction) => void;
} {
  const bytes = new WeakMap<IncomingMessage, Buffer>();
  let terminal = false;
  const reject = (res: Response): void => {
    if (terminal) return;
    terminal = true;
    try {
      integration.proof.revoke();
      res.status(403).json({ success: false, error: 'Smoke request refused' });
    } finally {
      // Owned startup cleanup owns its deadline. Never pass request bytes or secrets.
      integration.fatal(new Error('Smoke authentication boundary terminated'));
    }
  };
  return {
    verify(req, _res, body): void { bytes.set(req, Buffer.from(body)); },
    handle(req, res, next): void {
      if (terminal) return;
      try {
        if (req.method !== 'POST') throw new Error('Smoke method refused');
        if (req.path === '/api/v1/release-smoke/auth') {
          res.json(integration.proof.challenge(req.socket, req.body));
          return;
        }
        if (req.path !== '/api/v1/execute') throw new Error('Smoke route refused');
        const raw = bytes.get(req);
        bytes.delete(req);
        if (!raw) throw new Error('Raw smoke request unavailable');
        integration.proof.authorize(req.socket, req.headers, raw);
        integration.assertToolRequest(req.body);
      } catch { reject(res); return; }
      next(); // Only authenticated, admitted requests can reach registry dispatch.
    },
    parseError(_error, _req, res, _next): void { reject(res); },
  };
}

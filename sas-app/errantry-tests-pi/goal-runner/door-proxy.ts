/**
 * S-393: the recording door proxy — how an out-of-process driver's door calls become a trace.
 *
 * A child agent (Claude Code running `sas`) is pointed at this proxy (`SAS_API_URL`) instead of the app. Every
 * request is forwarded to the app unchanged (headers, token and `X-SAS-Run-Id` included); every `POST
 * /api/v1/execute` is also recorded — the action, its params and the door's answer — into the run's AgentDoor, so the
 * self-verify audit and the recorded trace see exactly what the agent sent and was shown. The event stream and every
 * other route are piped through untouched. Listens on 127.0.0.1 on an ephemeral port.
 */
import * as http from 'http';

import type { ExecuteResult, ToolResult } from './door';
import type { AgentDoor } from './drivers/types';

export interface DoorProxy {
  url: string;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAll(stream: http.IncomingMessage): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | null {
  const v = headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? null;
  return typeof v === 'string' ? v : null;
}

/** Parse a recorded /execute exchange into the call the agent made (null when the request was not a tool call). */
export function parseExecuteExchange(
  requestBody: Buffer,
  status: number,
  responseHeaders: http.IncomingHttpHeaders,
  responseBody: Buffer
): { tool: string; params: Record<string, unknown>; outcome: ExecuteResult } | null {
  let req: unknown;
  try {
    req = JSON.parse(requestBody.toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(req) || typeof req.action !== 'string') return null;
  const params = isRecord(req.params) ? req.params : {};
  let env: unknown = null;
  try {
    env = JSON.parse(responseBody.toString('utf8'));
  } catch {
    env = null;
  }
  const warnings = ['x-sas-auth-warning', 'x-sas-run-warning']
    .map((h: string) => headerValue(responseHeaders, h))
    .filter((v: string | null): v is string => v !== null && v !== '');
  const envOk = isRecord(env) && env.success === true;
  const data = isRecord(env) ? env.data : undefined;
  const result: ToolResult | null = isRecord(data) && typeof data.success === 'boolean' ? (data as ToolResult) : null;
  const intentId = isRecord(env) && typeof env.intentId === 'string' ? env.intentId : headerValue(responseHeaders, 'x-sas-intent-id');
  return {
    tool: req.action,
    params,
    outcome: {
      httpStatus: status,
      envelopeOk: envOk,
      result,
      error: envOk ? null : isRecord(env) && typeof env.error === 'string' ? env.error : `HTTP ${status}`,
      intentId,
      warnings,
    },
  };
}

export async function startDoorProxy(opts: { upstream: string; agent: AgentDoor }): Promise<DoorProxy> {
  const upstream = new URL(opts.upstream);
  if (upstream.protocol !== 'http:') throw new Error(`the door proxy forwards to http:// only (got ${opts.upstream})`);
  const sockets = new Set<import('net').Socket>();

  const server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
    const pathAndQuery = req.url ?? '/';
    const isExecute = req.method === 'POST' && pathAndQuery.split('?')[0] === '/api/v1/execute';
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: upstream.host };
    const forward = (body: Buffer | null): http.ClientRequest => {
      const upReq = http.request(
        { protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port, method: req.method, path: pathAndQuery, headers },
        (upRes: http.IncomingMessage) => {
          if (!isExecute) {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
            return;
          }
          void readAll(upRes).then((responseBody: Buffer) => {
            const call = parseExecuteExchange(body ?? Buffer.alloc(0), upRes.statusCode ?? 502, upRes.headers, responseBody);
            if (call) opts.agent.observe(call);
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            res.end(responseBody);
          });
        }
      );
      upReq.on('error', (err: Error) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: `goal-runner proxy: the app did not answer (${err.message})` }));
      });
      return upReq;
    };
    if (isExecute) {
      void readAll(req).then((body: Buffer) => {
        const upReq = forward(body);
        upReq.end(body);
      });
    } else {
      const upReq = forward(null);
      req.pipe(upReq);
    }
  });
  server.on('connection', (s: import('net').Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the door proxy has no TCP address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: (): Promise<void> =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

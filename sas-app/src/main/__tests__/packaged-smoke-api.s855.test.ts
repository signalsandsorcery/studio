/** @jest-environment node */
import type { Request, Response, NextFunction } from 'express';
import { Socket } from 'net';
import { smokeApiBoundary } from '../packaged-smoke-api';

function fixture(): {
  boundary: ReturnType<typeof smokeApiBoundary>; req: Request; res: Response;
  next: jest.Mock; json: jest.Mock; proof: { challenge: jest.Mock; authorize: jest.Mock; revoke: jest.Mock };
  admit: jest.Mock; fatal: jest.Mock; events: string[];
} {
  const events: string[] = [];
  const proof = { challenge: jest.fn(() => ({ mac: 'proof' })), authorize: jest.fn(() => { events.push('authorize'); }), revoke: jest.fn() };
  const admit = jest.fn(() => { events.push('admit'); });
  const fatal = jest.fn();
  const boundary = smokeApiBoundary({ proof, assertToolRequest: admit, observeToolResult: jest.fn(), fatal });
  const req = { method: 'POST', path: '/api/v1/execute', socket: new Socket(), headers: {}, body: { action: 'create_project' } } as unknown as Request;
  const json = jest.fn();
  const res = { status: jest.fn(() => res), json } as unknown as Response;
  const next = jest.fn(() => { events.push('dispatch'); });
  return { boundary, req, res, next, json, proof, admit, fatal, events };
}

test('authenticates preserved bytes before admission and dispatch, not reserialized JSON', () => {
  const f = fixture();
  const raw = Buffer.from('{  "action" : "create_project" }');
  f.boundary.verify(f.req, f.res, raw);
  raw.fill(0); // parser buffer ownership cannot alter the recorded bytes
  f.boundary.handle(f.req, f.res, f.next);
  expect(f.proof.authorize).toHaveBeenCalledWith(f.req.socket, {}, Buffer.from('{  "action" : "create_project" }'));
  expect(f.events).toEqual(['authorize', 'admit', 'dispatch']);
});

test.each(['missing bytes', 'authorization failure', 'admission failure', 'wrong method', 'other route'])('%s revokes before any dispatch', reason => {
  const f = fixture();
  if (reason !== 'missing bytes') f.boundary.verify(f.req, f.res, Buffer.from('{}'));
  if (reason === 'authorization failure') f.proof.authorize.mockImplementation(() => { throw new Error('secret details'); });
  if (reason === 'admission failure') f.admit.mockImplementation(() => { throw new Error('unowned project'); });
  if (reason === 'wrong method') f.req.method = 'GET';
  if (reason === 'other route') Object.assign(f.req, { path: '/api/v1/actions' });
  f.boundary.handle(f.req, f.res, f.next);
  expect(f.next).not.toHaveBeenCalled();
  expect(f.proof.revoke).toHaveBeenCalledTimes(1);
  expect(f.fatal).toHaveBeenCalledTimes(1);
  expect(f.res.status).toHaveBeenCalledWith(403);
  expect(f.json).toHaveBeenCalledWith({ success: false, error: 'Smoke request refused' });
});

test('challenge responds directly without registry dispatch', () => {
  const f = fixture();
  Object.assign(f.req, { path: '/api/v1/release-smoke/auth' });
  f.boundary.handle(f.req, f.res, f.next);
  expect(f.proof.challenge).toHaveBeenCalledWith(f.req.socket, f.req.body);
  expect(f.json).toHaveBeenCalledWith({ mac: 'proof' });
  expect(f.next).not.toHaveBeenCalled();
});

test('JSON parser errors revoke the session without leaking details', () => {
  const f = fixture();
  f.boundary.parseError(new Error('private body'), f.req, f.res, f.next as NextFunction);
  expect(f.proof.revoke).toHaveBeenCalledTimes(1);
  expect(f.fatal).toHaveBeenCalledTimes(1);
  expect(f.next).not.toHaveBeenCalled();
  expect(f.res.status).toHaveBeenCalledWith(403);
});

test('failed response writing cannot skip teardown or repeat it', () => {
  const f = fixture();
  f.json.mockImplementation(() => { throw new Error('response closed'); });
  expect(() => f.boundary.handle(f.req, f.res, f.next)).toThrow('response closed');
  f.boundary.parseError(new Error('private body'), f.req, f.res, f.next);
  f.boundary.handle(f.req, f.res, f.next);
  expect(f.next).not.toHaveBeenCalled();
  expect(f.proof.revoke).toHaveBeenCalledTimes(1);
  expect(f.fatal).toHaveBeenCalledTimes(1);
  expect(f.fatal.mock.calls[0][0].message).toBe('Smoke authentication boundary terminated');
});

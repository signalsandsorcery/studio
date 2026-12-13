'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
function requireThat(ok, message) { if (!ok) throw new Error(message); }
function mac(key, text) { return crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(text).digest('hex'); }
function challengeText(c, a, challenge) { return `sas-smoke-v1\n${c.nonce}\n${challenge}\n${a.pid}\n${a.corePid}\n${c.ports.mcp}`; }
function requestText(nonce, seq, body) { return `request\n${nonce}\n${seq}\n${crypto.createHash('sha256').update(body).digest('hex')}`; }
/** One authenticated HTTP/1.1 socket; no retry, redirects, pooling to another socket or reconnect. */
function authenticatedClient(contract, ack, signal, { Agent = http.Agent, request = http.request, randomBytes = crypto.randomBytes } = {}) {
  requireThat(/^[a-f0-9]{64}$/.test(contract.auth?.key || ''), 'Missing smoke authentication key');
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  const original = agent.createConnection.bind(agent); let connections = 0; let socket; let poisoned = false; let busy = false; let authenticated = false; let seq = 0;
  agent.createConnection = (...args) => { requireThat(++connections === 1 && !poisoned, 'Smoke reconnect forbidden'); return original(...args); };
  function close() { poisoned = true; agent.destroy(); }
  const abort = () => close(); signal.addEventListener('abort', abort);
  function exchange(route, body, headers = {}) {
    requireThat(!poisoned && !busy, 'Smoke connection unavailable/concurrent'); signal.throwIfAborted(); busy = true;
    return new Promise((resolve, reject) => {
      let settled = false; let req;
      const timer = setTimeout(() => finish(new Error('Authenticated request timed out; no retry')), 15000);
      function finish(error, value) { if (settled) return; settled = true; clearTimeout(timer); busy = false; if (error) { close(); reject(error); } else resolve(value); }
      try {
        req = request({ host: '127.0.0.1', port: contract.ports.api, path: route, method: 'POST', agent, signal,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } }, res => {
          let data = ''; res.setEncoding('utf8');
          res.on('data', part => { data += part; if (data.length > 1024 * 1024) { res.destroy(); finish(new Error('Oversized reply')); } });
          res.on('error', finish); res.on('aborted', () => finish(new Error('Reply aborted')));
          res.on('end', () => { try { requireThat(res.statusCode === 200, `Smoke HTTP ${res.statusCode}`); requireThat(!poisoned, 'Socket lost'); finish(null, JSON.parse(data)); } catch (e) { finish(e); } });
        });
        req.on('socket', current => {
          if (socket && current !== socket) { req.destroy(); finish(new Error('Smoke socket changed')); return; }
          if (!socket) { socket = current; socket.once('close', () => { poisoned = true; }); }
        });
        req.on('error', finish); req.end(body);
      } catch (e) { finish(e); }
    });
  }
  return {
    async authenticate() {
      requireThat(!authenticated, 'Already authenticated');
      const challenge = randomBytes(32).toString('hex');
      const r = await exchange('/api/v1/release-smoke/auth', JSON.stringify({ nonce: contract.nonce, challenge }));
      const expected = mac(contract.auth.key, challengeText(contract, ack, challenge));
      if (!/^[a-f0-9]{64}$/.test(r.mac || '') || !crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(r.mac, 'hex'))) {
        close(); throw new Error('Packaged bootstrap authentication failed');
      }
      requireThat(!poisoned, 'Authenticated socket lost'); authenticated = true;
    },
    async call(action, params) {
      requireThat(authenticated && !poisoned, 'No authenticated persistent socket');
      const body = JSON.stringify({ action, params }); const n = ++seq;
      return exchange('/api/v1/execute', body, { 'x-sas-smoke-seq': String(n), 'x-sas-smoke-mac': mac(contract.auth.key, requestText(contract.nonce, n, body)) });
    },
    close() { signal.removeEventListener('abort', abort); close(); },
  };
}
module.exports = { authenticatedClient, mac, challengeText, requestText };

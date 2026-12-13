'use strict';
// Pure reference for Mencius's validated-smoke-only registration. No HTTP server or effects on import.
const crypto = require('node:crypto');
const HEX = /^[a-f0-9]{64}$/;
function requireThat(ok, message) { if (!ok) throw new Error(message); }
function hmac(key, text) { return crypto.createHmac('sha256', Buffer.from(key, 'hex')).update(text).digest('hex'); }
function sameMac(actual, expected) { return HEX.test(actual || '') && crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex')); }
function proofSession({ validatedSmoke, nonce, key, pid, corePid, mcpPort }) {
  requireThat(validatedSmoke === true && HEX.test(nonce) && HEX.test(key), 'Validated smoke contract required');
  requireThat(Number.isSafeInteger(pid) && pid > 1 && Number.isSafeInteger(corePid) && corePid > 1 && pid !== corePid && mcpPort === 21870, 'Invalid owned identity');
  let bound; let dead = false; let sequence = 0;
  function refuse(message) { dead = true; throw new Error(message); }
  return {
    challenge(socket, input) {
      if (dead || bound || !socket || socket.destroyed || input?.nonce !== nonce || !HEX.test(input?.challenge || '')) refuse('Smoke challenge refused');
      bound = socket; socket.once('close', () => { dead = true; });
      return { mac: hmac(key, `sas-smoke-v1\n${nonce}\n${input.challenge}\n${pid}\n${corePid}\n${mcpPort}`) };
    },
    authorize(socket, headers, rawBody) {
      if (dead || !bound || socket !== bound || socket.destroyed || !Buffer.isBuffer(rawBody) || rawBody.length > 1024 * 1024) refuse('Smoke connection/body refused');
      const next = headers['x-sas-smoke-seq'];
      if (next !== String(sequence + 1) || !Number.isSafeInteger(sequence + 1)) refuse('Smoke sequence refused');
      const digest = crypto.createHash('sha256').update(rawBody).digest('hex');
      if (!sameMac(headers['x-sas-smoke-mac'], hmac(key, `request\n${nonce}\n${next}\n${digest}`))) refuse('Smoke request MAC refused');
      sequence++; // consume before dispatch; mutations are never replayed after uncertain execution
    },
    revoke() { dead = true; },
  };
}
module.exports = { proofSession };

/**
 * No unit test reaches the audio engine or the API of a Studio that runs on this computer: a connection to one of its
 * ports is refused before a socket opens, as if nothing listened there. A test that needs a server uses a free port.
 */
const net = require('net');

const isStudios = (port) => port >= 9998 && port <= 10010;
const mark = Symbol.for('studio.live-engine-guard');

if (!net.Socket.prototype[mark]) {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype[mark] = true;
  net.Socket.prototype.connect = function guarded(...args) {
    // net.connect() hands its arguments on as one normalized array.
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const port = Number(first && typeof first === 'object' ? first.port : first);
    if (!isStudios(port)) return connect.apply(this, args);
    const error = Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port} (unit tests never reach a running Studio)`), {
      code: 'ECONNREFUSED', errno: -61, syscall: 'connect', address: '127.0.0.1', port,
    });
    process.nextTick(() => this.destroy(error));
    return this;
  };
}

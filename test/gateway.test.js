'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { probeGateway } = require('../src/main/discord-gateway');

test('an early disconnect completes the gateway check without waiting for a timeout', async () => {
  const req = Object.assign(new EventEmitter(), { destroy() { this.closed = true; } });
  const pending = probeGateway({ request: () => req });
  req.emit('close');
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'request-closed-before-upgrade');
  assert.equal(req.closed, true);
});

test('the gateway deadline also covers a connection that never produces a response', async () => {
  const req = Object.assign(new EventEmitter(), { destroy() { this.closed = true; } });
  const result = await probeGateway({ timeoutMs: 10, request: () => req });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'total-timeout');
  assert.equal(req.closed, true);
});

// A loopback SOCKS5 proxy that relays every CONNECT to one local server and
// records the hostname it was asked for.
async function socksRelay(t, target, reply = 0) {
  const asked = [];
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0]));
      socket.once('data', (request) => {
        const length = request[4];
        asked.push(`${request.subarray(5, 5 + length)}:${request.readUInt16BE(5 + length)}`);
        if (reply) { socket.end(Buffer.from([5, reply, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        const upstream = net.connect(target, '127.0.0.1', () => {
          // Split the reply: TCP does not keep SOCKS messages whole.
          socket.write(Buffer.from([5, 0, 0]));
          setImmediate(() => { socket.write(Buffer.from([1, 0, 0, 0, 0, 0, 0])); socket.pipe(upstream).pipe(socket); });
        });
        upstream.on('error', () => socket.destroy());
        socket.once('close', () => upstream.destroy());
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { port: server.address().port, asked };
}

const plainHttp = (url, options) => http.get({ ...options, host: 'gateway.discord.gg', port: 443, path: '/' });

test('on macOS the gateway handshake goes through the strategy under test', async (t) => {
  const gateway = http.createServer();
  gateway.on('upgrade', (request, socket) => {
    const accept = crypto.createHash('sha1')
      .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => {});
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => gateway.close());
  const { port, asked } = await socksRelay(t, gateway.address().port);
  const result = await probeGateway({ port, timeoutMs: 3000, request: plainHttp, secure: (socket) => socket });
  assert.deepEqual(asked, ['gateway.discord.gg:443'], 'the name is resolved by the proxy');
  assert.equal(result.error, null);
  assert.equal(result.ok, true);
});

test('a gateway the proxy cannot reach fails the check instead of using the direct route', async (t) => {
  const { port, asked } = await socksRelay(t, 0, 5);
  const refused = await probeGateway({ port, timeoutMs: 3000 });
  assert.equal(refused.ok, false);
  assert.equal(asked.length, 1);
  const closedPort = await probeGateway({ port: 9, timeoutMs: 3000 });
  assert.equal(closedPort.ok, false);
});

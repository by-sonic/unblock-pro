'use strict';

const https = require('node:https');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const TIMEOUT_MS = 12000;
const GATEWAY_URL = 'https://gateway.discord.gg/?v=10&encoding=json';

// Opens a SOCKS5 tunnel to host:port. The name goes to the proxy unresolved, the
// way a browser sends it, so the strategy sees the same connection.
function connectThroughSocks(proxyPort, host, port, done) {
  const socket = net.connect(proxyPort, '127.0.0.1');
  let buffer = Buffer.alloc(0);
  let greeted = false;
  let settled = false;
  const finish = (error) => {
    if (settled) return;
    settled = true;
    socket.removeListener('data', onData);
    if (error) { socket.destroy(); done(error); return; }
    if (buffer.length) socket.unshift(buffer);
    done(null, socket);
  };
  const onData = (data) => {
    buffer = Buffer.concat([buffer, data]);
    if (!greeted) {
      if (buffer.length < 2) return;
      if (buffer[0] !== 5 || buffer[1] !== 0) { finish(new Error('socks-greeting-rejected')); return; }
      buffer = buffer.subarray(2);
      greeted = true;
      const name = Buffer.from(host, 'ascii');
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]));
    }
    if (buffer.length < 5) return;
    if (buffer[1] !== 0) { finish(new Error('socks-connect-rejected')); return; }
    const length = { 1: 10, 3: 7 + buffer[4], 4: 22 }[buffer[3]];
    if (!length) { finish(new Error('socks-invalid-reply')); return; }
    if (buffer.length < length) return;
    buffer = buffer.subarray(length);
    finish();
  };
  socket.on('data', onData);
  socket.once('error', finish);
  socket.once('close', () => finish(new Error('socks-closed')));
  socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])));
  return socket;
}

// `port` sends the check through the local SOCKS proxy (tpws on macOS). Without
// it the request goes out directly, which is right for winws on Windows.
function probeGateway({ timeoutMs = TIMEOUT_MS, port = null, request = https.get, randomBytes = crypto.randomBytes,
  secure = (socket) => tls.connect({ socket, servername: 'gateway.discord.gg' }) } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let req;
    let upgradedSocket;
    let tunnel;
    let response;
    let done = false;
    const finish = (ok, error = null, status = 0) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      upgradedSocket?.destroy();
      response?.destroy();
      req?.destroy();
      tunnel?.destroy();
      resolve({ url: GATEWAY_URL, label: 'Discord Gateway WebSocket', ok, status,
        elapsedMs: Date.now() - started, error });
    };
    const deadline = setTimeout(() => finish(false, 'total-timeout'), timeoutMs);
    try {
      const key = randomBytes(16).toString('base64');
      const expectedAccept = crypto.createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      req = request(GATEWAY_URL, {
        // Node ignores createConnection when an agent is set, `false` included.
        ...(port ? {} : { agent: false }),
        maxHeaderSize: 16384,
        headers: { Upgrade: 'websocket', Connection: 'Upgrade',
          'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
        ...(port ? { createConnection: (_options, connected) => {
          tunnel = connectThroughSocks(port, 'gateway.discord.gg', 443, (error, socket) => {
            if (error) connected(error); else connected(null, secure(socket));
          });
        } } : {})
      });
      req.on('upgrade', (res, socket) => {
        if (done) { socket.destroy(); return; }
        upgradedSocket = socket;
        const connection = String(res.headers.connection || '').toLowerCase().split(',').map((value) => value.trim());
        const valid = res.statusCode === 101 &&
          String(res.headers.upgrade || '').toLowerCase() === 'websocket' &&
          connection.includes('upgrade') && res.headers['sec-websocket-accept'] === expectedAccept;
        finish(valid, valid ? null : 'invalid-websocket-handshake', res.statusCode || 0);
      });
      req.on('response', (res) => {
        if (done) { res.destroy(); return; }
        response = res;
        finish(false, 'websocket-upgrade-rejected', res.statusCode || 0);
      });
      req.on('error', (error) => finish(false, error.code || 'request-error'));
      req.on('close', () => { if (!done) finish(false, 'request-closed-before-upgrade'); });
    } catch (error) {
      finish(false, error.code || 'request-setup-error');
    }
  });
}

module.exports = { GATEWAY_URL, probeGateway };

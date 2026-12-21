'use strict';

const https = require('node:https');
const crypto = require('node:crypto');
const TIMEOUT_MS = 12000;
const GATEWAY_URL = 'https://gateway.discord.gg/?v=10&encoding=json';

function probeGateway({ timeoutMs = TIMEOUT_MS, request = https.get, randomBytes = crypto.randomBytes } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let req;
    let upgradedSocket;
    let response;
    let done = false;
    const finish = (ok, error = null, status = 0) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      upgradedSocket?.destroy();
      response?.destroy();
      req?.destroy();
      resolve({ url: GATEWAY_URL, label: 'Discord Gateway WebSocket', ok, status,
        elapsedMs: Date.now() - started, error });
    };
    const deadline = setTimeout(() => finish(false, 'total-timeout'), timeoutMs);
    try {
      const key = randomBytes(16).toString('base64');
      const expectedAccept = crypto.createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      req = request(GATEWAY_URL, {
        agent: false,
        maxHeaderSize: 16384,
        headers: { Upgrade: 'websocket', Connection: 'Upgrade',
          'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' }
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

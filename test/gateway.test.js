'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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

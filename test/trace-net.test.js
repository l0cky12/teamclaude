// Whole conversations go over plain HTTP, so only to addresses where something
// else encrypts it or nothing leaves the computer.

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseListen } from '../src/trace-hub.js';
import { hubUrl } from '../src/trace-net.js';

test('traces are sent to Tailscale and loopback addresses only', () => {
  for (const ok of ['http://100.64.0.1:3470', 'http://100.127.255.254:3470', 'http://127.0.0.1:1', 'http://[::1]:1', 'http://[fd7a:115c:a1e0::1]:1', 'http://hub:3470']) hubUrl(ok);
  for (const bad of ['http://192.168.1.4:3470', 'http://10.0.0.1:1', 'http://100.128.0.1:1', 'http://8.8.8.8:1', 'http://[2001:db8::1]:1', 'https://100.64.0.1:1', 'http://u:p@100.64.0.1:1']) {
    assert.throws(() => hubUrl(bad), undefined, bad);
  }
});

test('the hub listens on Tailscale and loopback addresses only', () => {
  assert.deepEqual(parseListen('100.64.0.1:3470'), { host: '100.64.0.1', port: 3470 });
  assert.deepEqual(parseListen('[::1]:3470'), { host: '::1', port: 3470 });
  for (const bad of ['0.0.0.0:3470', '192.168.1.4:3470', '[::]:3470', ':3470', '3470', '127.0.0.1:99999']) assert.throws(() => parseListen(bad), undefined, bad);
});

// The connection between a collector and the hub. Whole conversations travel
// over it in plain HTTP, so it is allowed only where something else encrypts
// it or nothing leaves the computer: Tailscale's addresses and loopback. A LAN
// address is refused as well, since anyone on that network could listen.

import { lookup } from 'node:dns';
import { request } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

const PRIVATE = new BlockList();
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');

const pack = promisify(gzip);
// Long, because the hub answers a deletion only when it is off the disk.
const TIMEOUT_MS = 10 * 60_000;

/** @param {string} address */
export function isPrivateAddress(address) {
  const version = isIP(address);
  return version !== 0 && PRIVATE.check(address, version === 6 ? 'ipv6' : 'ipv4');
}

/** The hub answered, with something other than success. */
export class HubError extends Error {
  /** @param {number} status @param {any} body */
  constructor(status, body) {
    super(body?.error ? String(body.error) : `The hub answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

/** @param {string} text @returns {URL} */
export function hubUrl(text) {
  const url = new URL(text);
  if (url.protocol !== 'http:' || url.username || url.password) throw new Error('traces.url must look like http://<tailscale address>:<port>');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPrivateAddress(host)) throw new Error(`${host} is not a Tailscale or loopback address, so traces are not sent there`);
  return url;
}

/**
 * @param {{ url: string, key: string }} hub
 * @param {string} path
 * @param {{ method?: string, body?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<any>}
 */
export async function askHub(hub, path, { method = 'GET', body, signal } = {}) {
  const url = new URL(path, hubUrl(hub.url));
  const packed = body === undefined ? null : await pack(body);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method, signal, timeout: TIMEOUT_MS,
      headers: { authorization: `Bearer ${hub.key}`, ...(packed ? { 'content-encoding': 'gzip', 'content-length': packed.length } : {}) },
      // The address that is checked is the one connected to.
      lookup: (host, options, done) => lookup(host, { ...options, all: false }, (err, address, family) => {
        const found = /** @type {any} */ (address);
        if (!err && !isPrivateAddress(found)) err = new Error(`${host} is not on Tailscale, so traces are not sent there`);
        if (options.all) /** @type {any} */ (done)(err, err ? [] : [{ address: found, family }]);
        else done(err, found, family);
      }),
    }, res => {
      /** @type {Buffer[]} */
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('error', reject);
      res.on('end', () => {
        let answer = null;
        try { answer = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* reported by status */ }
        if (res.statusCode === 200) resolve(answer);
        else reject(new HubError(res.statusCode ?? 0, answer));
      });
    });
    req.on('timeout', () => req.destroy(new Error('The hub did not answer in time')));
    req.on('error', reject);
    req.end(packed ?? undefined);
  });
}

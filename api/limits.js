'use strict';
// Limits kept in memory, and the visitor's real address behind the proxies on ghost-net.
const net = require('node:net');
const C = require('./config');

// --- the visitor's address: walk X-Forwarded-For from the right, skipping the proxies we trust ---------------------------------
function parseTrust(spec) {
  const out = [];
  for (const part of String(spec).split(',').map((s) => s.trim()).filter(Boolean)) {
    if (part === 'loopback') { out.push(['127.0.0.0', 8], ['::1', 128]); continue; }
    const [ip, bits] = part.split('/');
    if (net.isIP(ip)) out.push([ip, bits === undefined ? (net.isIPv6(ip) ? 128 : 32) : Number(bits)]);
  }
  return out;
}
const TRUST = parseTrust(C.TRUST_PROXY);
const v4 = (ip) => ip.split('.').reduce((n, x) => (n << 8) + Number(x), 0) >>> 0;
const plain = (ip) => (ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
function trusted(ipRaw) {
  const ip = plain(ipRaw);
  for (const [net0, bits] of TRUST) {
    if (net.isIPv4(ip) && net.isIPv4(net0)) {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      if ((v4(ip) & mask) === (v4(net0) & mask)) return true;
    } else if (ip === net0) return true;
  }
  return false;
}
function clientIp(req) {
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => plain(s.trim())).filter((s) => net.isIP(s));
  let ip = plain(req.socket.remoteAddress);
  for (let i = chain.length - 1; i >= 0 && trusted(ip); i--) ip = chain[i];
  return ip || 'unknown';
}

// --- sliding windows ----------------------------------------------------------------------------------------------------------
class Window {
  constructor(ms) { this.ms = ms; this.hits = new Map(); setInterval(() => this.sweep(), Math.min(ms, 60000)).unref(); }
  now() { return Date.now(); }
  list(key) { const t = this.now() - this.ms; const l = (this.hits.get(key) || []).filter((x) => x > t); if (l.length) this.hits.set(key, l); else this.hits.delete(key); return l; }
  count(key) { return this.list(key).length; }
  hit(key) { const l = this.list(key); l.push(this.now()); this.hits.set(key, l); return l.length; }
  clear(key) { this.hits.delete(key); }
  sweep() { for (const k of [...this.hits.keys()]) this.list(k); }
  oldest(key) { const l = this.list(key); return l.length ? l[0] : null; }
}

const MIN15 = 15 * 60 * 1000, HOUR = 60 * 60 * 1000;
const limits = {
  failName: new Window(MIN15), failIp: new Window(MIN15), triesIp: new Window(60 * 1000),
  createIp: new Window(HOUR), forgotIp: new Window(HOUR), resetAccount: new Window(HOUR), emailAccount: new Window(HOUR),
};

class Limited extends Error { constructor(message) { super(message); this.code = 429; } }

/** Before any password check: the broad per-minute ceiling, and the failure counts. Getting it right never uses the allowance. */
function beforePasswordCheck(ip, nameKey) {
  if (limits.triesIp.hit(ip) > C.TRIES_PER_MINUTE) throw new Limited('Too many tries. Wait a minute and try again.');
  if ((nameKey && limits.failName.count(nameKey) >= C.FAIL_PER_NAME) || limits.failIp.count(ip) >= C.FAIL_PER_IP) {
    throw new Limited('Too many wrong passwords. Wait 15 minutes and try again.');
  }
}
function failedPassword(ip, nameKey) { if (nameKey) limits.failName.hit(nameKey); limits.failIp.hit(ip); }

module.exports = { clientIp, limits, Limited, beforePasswordCheck, failedPassword, Window };

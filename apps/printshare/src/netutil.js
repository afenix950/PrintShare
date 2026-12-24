'use strict';
const os = require('os');

function normalizeIp(ip) {
  if (!ip) return '';
  return String(ip).replace(/^::ffff:/i, '');
}

function isPrivateIp(raw) {
  const ip = normalizeIp(raw);
  if (ip === '::1' || /^fe80:/i.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip)) return true;
  const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = +m[1];
  const b = +m[2];
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) // CGNAT / Tailscale-style ranges
  );
}

/** IPv4 addresses of active, non-internal interfaces (virtual adapters last). */
function lanInterfaces() {
  const res = [];
  const ifs = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifs)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      if (/^169\.254\./.test(a.address)) continue;
      const virtual = /virtual|vmware|vbox|hyper-v|vethernet|loopback|wsl|docker|tap|tun/i.test(name);
      res.push({ name, address: a.address, netmask: a.netmask, virtual });
    }
  }
  return res.sort((x, y) => Number(x.virtual) - Number(y.virtual));
}

function lanIps() {
  return lanInterfaces().map((i) => i.address);
}

function toInt(ip) {
  return ip.split('.').reduce((acc, o) => ((acc << 8) | (+o & 255)) >>> 0, 0);
}
function fromInt(n) {
  return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
}

function broadcastAddresses() {
  const set = new Set(['255.255.255.255']);
  for (const i of lanInterfaces()) {
    if (!i.netmask) continue;
    const b = (toInt(i.address) | (~toInt(i.netmask) >>> 0)) >>> 0;
    set.add(fromInt(b));
  }
  return [...set];
}

module.exports = { normalizeIp, isPrivateIp, lanInterfaces, lanIps, broadcastAddresses };

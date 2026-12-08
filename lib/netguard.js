// Network safety helpers: SSRF-safe IP classification, guarded DNS lookups,
// redirect validation and a local egress proxy that yt-dlp/ffmpeg are forced through.
import net from 'node:net';
import dns from 'node:dns';
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';

/* ------------------------------------------------------------------ *
 * IP classification                                                   *
 * IPv4 and IPv6 rules live in SEPARATE block lists. (A shared list     *
 * containing ::ffff:0:0/96 makes Node flag EVERY IPv4 address.)        *
 * IPv4-mapped / NAT64 / 6to4 IPv6 forms are unwrapped by hand.         *
 * ------------------------------------------------------------------ */
const v4 = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) v4.addSubnet(a, p, 'ipv4');

const v6 = new net.BlockList();
for (const [a, p] of [
  ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2001:10::', 28], ['3fff::', 20],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]
]) v6.addSubnet(a, p, 'ipv6');

function expandV6(input) {
  let ip = String(input).split('%')[0].toLowerCase();
  const m = ip.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/); // dotted IPv4 tail, e.g. ::ffff:127.0.0.1
  if (m) {
    if (!net.isIPv4(m[2])) return null;
    const p = m[2].split('.').map(Number);
    ip = `${m[1]}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  if (!net.isIPv6(ip)) return null;
  const parts = ip.split('::');
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  const fill = parts.length > 1 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail].map(g => parseInt(g, 16));
  return groups.length === 8 && groups.every(Number.isInteger) ? groups : null;
}
const v4FromGroups = (a, b) => `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;

/** true only for a globally routable unicast address. Unknown / malformed input => false. */
export function isPublicIp(ip) {
  if (typeof ip !== 'string') return false;
  if (net.isIPv4(ip)) return !v4.check(ip, 'ipv4');
  const g = expandV6(ip);
  if (!g) return false;
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) return !v4.check(v4FromGroups(g[6], g[7]), 'ipv4'); // ::ffff:a.b.c.d
  if (g.slice(0, 6).every(x => x === 0)) return false;                                                       // ::, ::1, ::a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return !v4.check(v4FromGroups(g[6], g[7]), 'ipv4'); // NAT64
  if (g[0] === 0x2002) return !v4.check(v4FromGroups(g[1], g[2]), 'ipv4');                                   // 6to4
  if ((g[0] & 0xe000) !== 0x2000) return false;                                                              // only 2000::/3 is global unicast
  return !v6.check(g.map(x => x.toString(16)).join(':'), 'ipv6');
}

/* ------------------------------------------------------------------ *
 * Hostname checks                                                     *
 * ------------------------------------------------------------------ */
const BAD_SUFFIXES = ['.localhost', '.local', '.localdomain', '.internal', '.intranet', '.lan', '.home', '.corp', '.private', '.home.arpa', '.in-addr.arpa', '.ip6.arpa'];
/** Syntactic check only (DNS is checked separately). */
export function checkHostname(host) {
  if (typeof host !== 'string') return false;
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h || h.length > 253 || h.startsWith('[') || h.includes(':')) return false;
  if (net.isIP(h) || h === 'localhost' || !h.includes('.')) return false;
  if (BAD_SUFFIXES.some(s => h.endsWith(s))) return false;
  if (!/^[a-z0-9._-]+$/.test(h)) return false; // URL() already punycodes IDNs
  return true;
}

/** dns.lookup replacement: every returned address must be public, otherwise the connection is refused. */
export function guardedLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  dns.lookup(hostname, { ...options, all: true }, (err, records) => {
    if (err) return cb(err);
    if (!records?.length || records.some(r => !isPublicIp(r.address))) {
      const e = new Error('Destination is not a public address'); e.code = 'EBLOCKED'; return cb(e);
    }
    if (options?.all) return cb(null, records);
    cb(null, records[0].address, records[0].family);
  });
}

/** Resolve a hostname for validation. status: 'ok' | 'unresolved' | 'blocked' */
export async function resolveHost(host) {
  const records = await dns.promises.lookup(host, { all: true }).catch(() => []);
  if (!records.length) return { status: 'unresolved', records };
  if (records.some(r => !isPublicIp(r.address))) return { status: 'blocked', records };
  return { status: 'ok', records };
}

/* ------------------------------------------------------------------ *
 * Redirect validation (every hop is validated AND connects through     *
 * guardedLookup, so DNS rebinding between check and connect is closed) *
 * ------------------------------------------------------------------ */
export class RedirectBlockedError extends Error { constructor() { super('redirect blocked'); this.code = 'EREDIRECT'; } }

function headOnce(href, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.request(href, {
      method: 'GET', lookup: guardedLookup, agent: false, timeout: timeoutMs,
      headers: { 'user-agent': 'Mozilla/5.0', range: 'bytes=0-0', accept: '*/*' }
    }, res => { res.destroy(); resolve({ status: res.statusCode, location: res.headers.location }); });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

export async function followRedirects(startUrl, { validate, maxHops = 5, timeoutMs = 6000, fetchHead = headOnce }) {
  let current = startUrl;
  for (let hop = 0; hop <= maxHops; hop++) {
    let r;
    try { r = await fetchHead(current, timeoutMs); }
    catch (e) { if (e?.code === 'EBLOCKED') throw new RedirectBlockedError(); return current; } // plain network failure: let yt-dlp report it
    if (r.status >= 300 && r.status < 400 && r.location) {
      let next;
      try { next = new URL(r.location, current); } catch { throw new RedirectBlockedError(); }
      if (next.protocol !== 'https:') throw new RedirectBlockedError();
      try { current = await validate(next.href); } catch { throw new RedirectBlockedError(); }
      continue;
    }
    return current;
  }
  throw new RedirectBlockedError();
}

/* ------------------------------------------------------------------ *
 * Egress proxy: yt-dlp (and ffmpeg) are started with --proxy pointing  *
 * here, so EVERY request they make - redirects, CDN/media hosts,       *
 * embedded players - is checked. Only HTTPS CONNECT to port 443, only  *
 * to public IPs, resolved and pinned at connect time.                  *
 * ------------------------------------------------------------------ */
export function startEgressProxy({ allowPorts = [443], maxTunnels = 64, idleMs = 90000, log = () => {} } = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  const expected = 'Basic ' + Buffer.from(`noyonx:${token}`).toString('base64');
  let tunnels = 0;
  const server = http.createServer((req, res) => { res.writeHead(403, { Connection: 'close' }); res.end('Only HTTPS tunnels are allowed'); });

  server.on('connect', (req, client, head) => {
    const reply = (code, text) => { try { client.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n${code === 407 ? 'Proxy-Authenticate: Basic realm="egress"\r\n' : ''}\r\n`); } catch { /* ignore */ } };
    client.on('error', () => {});
    const given = Buffer.from(String(req.headers['proxy-authorization'] || '')), want = Buffer.from(expected);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return reply(407, 'Proxy Authentication Required');
    const m = /^(\[[^\]]+\]|[^:\s]+):(\d{1,5})$/.exec(req.url || '');
    if (!m) return reply(400, 'Bad Request');
    const host = m[1].replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, ''), port = Number(m[2]);
    if (!allowPorts.includes(port)) { log(`egress: port ${port} denied`); return reply(403, 'Forbidden'); }
    if (net.isIP(host) ? !isPublicIp(host) : !checkHostname(host)) { log('egress: blocked destination (name/ip rule)'); return reply(403, 'Forbidden'); }
    if (tunnels >= maxTunnels) return reply(503, 'Busy');
    tunnels++;
    let done = false; const release = () => { if (!done) { done = true; tunnels--; } };
    const upstream = net.connect({ host, port, lookup: guardedLookup, timeout: idleMs });
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.setTimeout(idleMs); client.setTimeout(idleMs);
      upstream.pipe(client); client.pipe(upstream);
    });
    let connected = false;
    upstream.once('connect', () => { connected = true; });
    upstream.on('error', e => {
      if (e.code === 'EBLOCKED') log('egress: blocked destination (dns rule)');
      if (!connected) reply(e.code === 'EBLOCKED' ? 403 : 502, e.code === 'EBLOCKED' ? 'Forbidden' : 'Bad Gateway'); else client.destroy();
      upstream.destroy();
    });
    upstream.on('timeout', () => { upstream.destroy(); client.destroy(); });
    client.on('timeout', () => { upstream.destroy(); client.destroy(); });
    upstream.on('close', () => { release(); client.destroy(); });
    client.on('close', () => { release(); upstream.destroy(); });
  });
  server.on('clientError', (e, sock) => { try { sock.destroy(); } catch { /* ignore */ } });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ port, token, url: `http://noyonx:${token}@127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

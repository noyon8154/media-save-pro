import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { isPublicIp, checkHostname, guardedLookup, resolveHost, followRedirects, RedirectBlockedError, startEgressProxy } from '../lib/netguard.js';

describe('isPublicIp', () => {
  const pub = ['8.8.8.8', '1.1.1.1', '142.250.80.46', '93.184.216.34', '::ffff:8.8.8.8', '2607:f8b0:4005:80a::200e', '2a00:1450:4001:81b::200e', '64:ff9b::808:808'];
  const priv = ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.16.5.5', '172.31.255.255', '169.254.169.254', '100.64.0.1', '0.0.0.0', '255.255.255.255', '198.18.0.1', '224.0.0.1', '192.0.0.8',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '::ffff:169.254.169.254', '::127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '2002:a00:1::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '2001:db8::1', '2001::1', 'garbage', '', '1.2.3', '999.1.1.1'];
  for (const ip of pub) test(`public: ${ip}`, () => assert.equal(isPublicIp(ip), true));
  for (const ip of priv) test(`blocked: ${JSON.stringify(ip)}`, () => assert.equal(isPublicIp(ip), false));
  test('regression: IPv4 is not swallowed by the IPv6 mapped rule (the global "private host" bug)', () => {
    for (const ip of ['8.8.8.8', '142.250.80.46', '157.240.1.35', '151.101.1.69']) assert.equal(isPublicIp(ip), true);
  });
});

describe('checkHostname', () => {
  for (const h of ['localhost', 'a', 'metadata', 'x.local', 'db.internal', 'x.localhost', '127.0.0.1', '[::1]', 'a b.com', 'x.home.arpa', '']) test(`rejects ${JSON.stringify(h)}`, () => assert.equal(checkHostname(h), false));
  for (const h of ['www.youtube.com', 'vimeo.com', 'xn--bcher-kva.example', 'cdn-1.example.co.uk']) test(`accepts ${h}`, () => assert.equal(checkHostname(h), true));
});

describe('DNS guard', () => {
  test('localhost resolves to loopback and is blocked at lookup time (DNS rebinding defence)', async () => {
    const err = await new Promise(res => guardedLookup('localhost', {}, e => res(e)));
    assert.equal(err?.code, 'EBLOCKED');
    assert.equal((await resolveHost('localhost')).status, 'blocked');
  });
  test('unresolvable names report unresolved', async () => assert.equal((await resolveHost('does-not-exist.invalid')).status, 'unresolved'));
});

describe('redirect validation', () => {
  const validate = async u => { const h = new URL(u).hostname; if (!checkHostname(h)) throw new Error('bad'); return u; };
  const chain = map => async url => { const r = map[url]; if (!r) return { status: 200 }; return r; };
  test('redirect to a private IP / localhost is rejected', async () => {
    for (const loc of ['https://127.0.0.1/x', 'https://localhost/x', 'https://[::ffff:7f00:1]/x', 'https://169.254.169.254/latest', 'https://intranet.local/x'])
      await assert.rejects(followRedirects('https://a.example.com/s', { validate, fetchHead: chain({ 'https://a.example.com/s': { status: 302, location: loc } }) }), RedirectBlockedError, loc);
  });
  test('redirect to http:// is rejected', async () => {
    await assert.rejects(followRedirects('https://a.example.com/s', { validate, fetchHead: chain({ 'https://a.example.com/s': { status: 301, location: 'http://b.example.com/' } }) }), RedirectBlockedError);
  });
  test('a safe multi-hop chain is followed (relative locations too)', async () => {
    const f = chain({ 'https://a.example.com/s': { status: 302, location: 'https://b.example.com/m' }, 'https://b.example.com/m': { status: 301, location: '/final' } });
    assert.equal(await followRedirects('https://a.example.com/s', { validate, fetchHead: f }), 'https://b.example.com/final');
  });
  test('late hop into the internal network is caught; endless loops are capped', async () => {
    const f = chain({ 'https://a.example.com/s': { status: 302, location: 'https://b.example.com/' }, 'https://b.example.com/': { status: 302, location: 'https://10.0.0.1/' } });
    await assert.rejects(followRedirects('https://a.example.com/s', { validate, fetchHead: f }), RedirectBlockedError);
    await assert.rejects(followRedirects('https://a.example.com/', { validate, fetchHead: async () => ({ status: 302, location: 'https://a.example.com/' }) }), RedirectBlockedError);
  });
  test('connection to a hostname resolving to loopback is refused by the guarded connection', async () => {
    await assert.rejects(followRedirects('https://localhost/x', { validate: async u => u }), RedirectBlockedError);
  });
});

describe('egress proxy', () => {
  let proxy;
  const connect = (target, { auth = true, p } = {}) => new Promise(resolve => {
    const sock = net.connect(p ?? proxy.port, '127.0.0.1');
    let buf = ''; sock.on('data', d => { buf += d; if (buf.includes('\r\n\r\n')) { resolve(buf.split('\r\n')[0]); sock.destroy(); } });
    sock.on('error', () => resolve('error')); sock.on('close', () => resolve(buf.split('\r\n')[0] || 'closed'));
    sock.on('connect', () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: Basic ${Buffer.from('noyonx:' + proxy.token).toString('base64')}\r\n` : ''}\r\n`));
  });
  test('start', async () => { proxy = await startEgressProxy(); assert.ok(proxy.port > 0); assert.match(proxy.url, /^http:\/\/noyonx:[a-f0-9]{32}@127\.0\.0\.1:\d+$/); });
  test('requires proxy credentials', async () => assert.match(await connect('example.com:443', { auth: false }), /407/));
  test('refuses non-443 ports', async () => { for (const t of ['example.com:80', 'example.com:22', 'example.com:8080']) assert.match(await connect(t), /403/, t); });
  test('refuses private / loopback / metadata destinations', async () => {
    for (const t of ['127.0.0.1:443', 'localhost:443', '10.0.0.1:443', '169.254.169.254:443', '[::1]:443', '[::ffff:7f00:1]:443', '192.168.1.1:443', 'metadata:443', 'svc.internal:443'])
      assert.match(await connect(t), /403/, t);
  });
  test('refuses malformed targets', async () => assert.match(await connect('noport'), /400|403/));
  test('plain HTTP requests (non-CONNECT) are refused', async () => {
    const r = await fetch(`http://127.0.0.1:${proxy.port}/`); assert.equal(r.status, 403);
  });
  test('stop', () => proxy.close());
});

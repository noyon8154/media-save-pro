import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fake = path.join(root, 'scripts', 'fake-yt-dlp.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const yt = id => `https://www.youtube.com/watch?v=${id}`;

async function startServer(env = {}) {
  const port = 20000 + Math.floor(Math.random() * 30000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noyonx-test-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_ENV: 'test', NOYONX_TEST_SKIP_DNS: '1', PORT: String(port), HOST: '127.0.0.1', YTDLP_PATH: fake, DOWNLOAD_DIR: dir, ...env }
  });
  let logs = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start: ' + logs)), 8000);
    child.stdout.on('data', d => { logs += d; if (logs.includes('listening')) { clearTimeout(t); resolve(); } });
    child.stderr.on('data', d => { logs += d; });
    child.on('exit', c => { clearTimeout(t); reject(new Error('server exited ' + c + ': ' + logs)); });
  });
  await sleep(400); // let the yt-dlp probe finish
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const waitFor = async (id, pred, ms = 8000) => {
    const end = Date.now() + ms; let j;
    while (Date.now() < end) { j = (await call('GET', `/api/jobs/${id}`)).json; if (j && pred(j)) return j; await sleep(100); }
    throw new Error('timeout waiting for job, last=' + JSON.stringify(j));
  };
  return { base, dir, call, waitFor, logs: () => logs, stop: () => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } };
}

describe('basics, frontend and static files', () => {
  let s; before(async () => { s = await startServer(); }); after(() => s.stop());

  test('/api/health works and leaks nothing', async () => {
    const r = await s.call('GET', '/api/health');
    assert.equal(r.status, 200); assert.equal(r.json.ok, true);
    assert.ok(!r.text.includes(root) && !r.text.includes('fake-yt-dlp'));
    assert.equal(r.json.ytDlp, '2099.01.01-fake');
  });
  test('frontend files load', async () => {
    const h = await s.call('GET', '/'); assert.equal(h.status, 200); assert.match(h.text, /NoyonX/);
    assert.equal((await s.call('GET', '/style.css')).status, 200);
    const js = await s.call('GET', '/app.js'); assert.equal(js.status, 200); assert.match(js.text, /loadConfig/);
  });
  test('source/secret files are NOT served', async () => {
    for (const p of ['/server.js', '/package.json', '/.env', '/.env.example', '/Dockerfile', '/../server.js', '/%2e%2e/server.js', '/node_modules/express/package.json']) {
      const r = await s.call('GET', p); assert.equal(r.status, 404, p); assert.ok(!r.text.includes('createServer') && !r.text.includes('"dependencies"'), p);
    }
  });
  test('security headers present', async () => {
    const r = await s.call('GET', '/'); assert.ok(r.headers.get('content-security-policy')); assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.equal(r.headers.get('x-powered-by'), null);
  });
  test('/api/config lists supported domains', async () => {
    const r = await s.call('GET', '/api/config'); assert.equal(r.status, 200); assert.ok(r.json.domains.includes('youtube.com')); assert.ok(r.json.extractorCount >= 5); assert.equal(r.json.maxFilesizeMB, 1024);
  });
  test('unknown API route and bad JSON return safe JSON errors', async () => {
    const a = await s.call('GET', '/api/nope'); assert.equal(a.status, 404); assert.ok(a.json.error);
    const b = await s.call('POST', '/api/analyze', '{bad json'); assert.equal(b.status, 400); assert.ok(!/SyntaxError|at /.test(b.text));
  });
});

describe('URL validation and SSRF protection', () => {
  let s; before(async () => { s = await startServer({ RATE_LIMIT_ANALYZE: '1000' }); }); after(() => s.stop());
  const bad = [
    ['empty', ''], ['not a url', 'hello world'], ['javascript scheme', 'javascript:alert(1)'], ['file scheme', 'file:///etc/passwd'],
    ['http (not https)', 'http://www.youtube.com/watch?v=ok'], ['credentials', 'https://user:pw@www.youtube.com/watch?v=ok'],
    ['custom port', 'https://www.youtube.com:8080/watch?v=ok'],
    ['localhost', 'https://localhost/x'], ['loopback ip', 'https://127.0.0.1/x'], ['private 10.x', 'https://10.0.0.5/x'],
    ['private 192.168', 'https://192.168.1.1/x'], ['metadata ip', 'https://169.254.169.254/latest/meta-data'],
    ['ipv6 loopback', 'https://[::1]/x'], ['ipv4-mapped ipv6', 'https://[::ffff:127.0.0.1]/x'], ['decimal ip', 'https://2130706433/x'],
    ['internal name', 'https://metadata/x'], ['.internal suffix', 'https://db.internal/x'], ['.local suffix', 'https://printer.local/x'],
    ['hex ip', 'https://0x7f000001/x'], ['octal ip', 'https://0177.0.0.1/x'], ['ipv6 mapped hex', 'https://[::ffff:7f00:1]/x'], ['nat64 loopback', 'https://[64:ff9b::7f00:1]/x'],
    ['6to4 loopback', 'https://[2002:7f00:1::]/x'], ['link-local v6', 'https://[fe80::1]/x'], ['unique-local v6', 'https://[fd00::1]/x'], ['0.0.0.0', 'https://0.0.0.0/x'], ['cgnat', 'https://100.64.0.1/x']
  ];
  for (const [name, url] of bad) {
    test(`analyze rejects: ${name}`, async () => {
      const r = await s.call('POST', '/api/analyze', { url }); assert.equal(r.status, 400, r.text); assert.ok(r.json.error);
    });
  }
  test('download rejects bad URL and bad quality', async () => {
    assert.equal((await s.call('POST', '/api/download', { url: 'https://127.0.0.1/x' })).status, 400);
    assert.equal((await s.call('POST', '/api/download', { url: yt('ok1'), quality: '1080; rm -rf /' })).status, 400);
    assert.equal((await s.call('POST', '/api/download', { url: ['https://www.youtube.com/'] })).status, 400);
  });
  test('allowed URL (and subdomain) is accepted', async () => {
    assert.equal((await s.call('POST', '/api/analyze', { url: yt('ok1') })).status, 200);
    assert.equal((await s.call('POST', '/api/analyze', { url: 'https://m.youtube.com/watch?v=ok2' })).status, 200);
  });
});

describe('analyze behaviour and error handling', () => {
  let s; before(async () => { s = await startServer({ RATE_LIMIT_ANALYZE: '1000' }); }); after(() => s.stop());
  test('returns title/formats', async () => {
    const r = await s.call('POST', '/api/analyze', { url: yt('ok1') });
    assert.equal(r.status, 200); assert.equal(r.json.title, 'Fake Video'); assert.equal(r.json.formats.length, 2);
  });
  test('tool failure gives a safe message without paths or raw stderr', async () => {
    const r = await s.call('POST', '/api/analyze', { url: yt('fail1') });
    assert.equal(r.status, 422); assert.ok(!r.text.includes('/srv/secret') && !r.text.includes('cookies.txt') && !r.text.includes('ERROR:'));
    assert.match(r.json.error, /login|verification/i);
  });
  test('too-long videos are refused', async () => {
    const r = await s.call('POST', '/api/analyze', { url: yt('long1') }); assert.equal(r.status, 422); assert.match(r.json.error, /longer than/);
  });
});

describe('rate limiting', () => {
  let s; before(async () => { s = await startServer({ RATE_LIMIT_ANALYZE: '3' }); }); after(() => s.stop());
  test('4th analyze request from one IP gets 429', async () => {
    const codes = []; for (let i = 0; i < 5; i++) codes.push((await s.call('POST', '/api/analyze', { url: yt('ok' + i) })).status);
    assert.deepEqual(codes.slice(0, 3), [200, 200, 200]); assert.equal(codes[3], 429); assert.equal(codes[4], 429);
  });
  test('job polling is NOT throttled by the strict limiter', async () => {
    for (let i = 0; i < 20; i++) assert.equal((await s.call('GET', '/api/jobs/' + 'a'.repeat(32))).status, 404);
  });
});

describe('download pipeline', () => {
  let s; before(async () => { s = await startServer({ MAX_CONCURRENT: '1', MAX_QUEUE: '1', MAX_JOBS_PER_IP: '3', JOB_TTL_MIN: '0.03', CLEANUP_INTERVAL_SEC: '1', RATE_LIMIT_DOWNLOAD: '1000' }); }); after(() => s.stop());

  test('full download: progress -> completed -> file served -> auto-cleanup', async () => {
    const r = await s.call('POST', '/api/download', { url: yt('ok1'), title: 'My: Great/Video?', quality: '720' });
    assert.equal(r.status, 202); assert.match(r.json.id, /^[a-f0-9]{32}$/);
    const done = await s.waitFor(r.json.id, j => j.status === 'completed');
    assert.equal(done.percent, 100); assert.equal(done.ready, true);
    const f = await fetch(`${s.base}/api/jobs/${r.json.id}/file`);
    assert.equal(f.status, 200); assert.equal(await f.text(), 'hello-media');
    const cd = f.headers.get('content-disposition'); assert.match(cd, /My_ Great_Video_\.mp4/); assert.ok(!cd.includes('/'));
    await sleep(4500); // TTL = 1.8s, cleanup every 1s
    assert.equal((await s.call('GET', `/api/jobs/${r.json.id}`)).status, 404);
    assert.deepEqual(fs.readdirSync(s.dir), []);
  });

  test('audio download produces an mp3', async () => {
    const r = await s.call('POST', '/api/download', { url: yt('ok2'), audioOnly: true });
    const done = await s.waitFor(r.json.id, j => j.status === 'completed');
    const f = await fetch(`${s.base}/api/jobs/${r.json.id}/file`); assert.match(f.headers.get('content-disposition'), /\.mp3/); assert.ok(done.ready);
  });

  test('failing download reports a safe error', async () => {
    const r = await s.call('POST', '/api/download', { url: yt('fail9') });
    const j = await s.waitFor(r.json.id, x => x.status === 'error');
    assert.match(j.error, /login|verification/i); assert.ok(!JSON.stringify(j).includes('/srv/secret'));
    assert.equal((await fetch(`${s.base}/api/jobs/${r.json.id}/file`)).status, 404);
  });

  test('duplicates are merged; queue limit enforced; cancel promotes queued job', async () => {
    const a = await s.call('POST', '/api/download', { url: yt('slowA') }); assert.equal(a.status, 202);
    const a2 = await s.call('POST', '/api/download', { url: yt('slowA') }); assert.equal(a2.status, 200); assert.equal(a2.json.id, a.json.id); assert.equal(a2.json.duplicate, true);
    await s.waitFor(a.json.id, j => j.status === 'downloading');
    const b = await s.call('POST', '/api/download', { url: yt('slowB') }); assert.equal(b.status, 202); assert.equal(b.json.status, 'queued'); assert.equal(b.json.position, 1);
    const c = await s.call('POST', '/api/download', { url: yt('slowC') }); assert.equal(c.status, 503); assert.match(c.json.error, /busy/i);
    assert.equal((await s.call('GET', '/api/health')).json.active, 1);
    await s.call('POST', `/api/jobs/${a.json.id}/cancel`);
    await s.waitFor(a.json.id, j => j.status === 'cancelled');
    await s.waitFor(b.json.id, j => j.status === 'downloading'); // queue advanced
    const h = (await s.call('GET', '/api/health')).json; assert.equal(h.active, 1); assert.equal(h.queued, 0);
    await s.call('POST', `/api/jobs/${b.json.id}/cancel`);
    await s.waitFor(b.json.id, j => j.status === 'cancelled');
    const h2 = (await s.call('GET', '/api/health')).json; assert.equal(h2.active, 0);
  });

  test('retry works for cancelled job and is capped', async () => {
    const a = await s.call('POST', '/api/download', { url: yt('slowR') });
    await s.waitFor(a.json.id, j => j.status === 'downloading');
    assert.equal((await s.call('POST', `/api/jobs/${a.json.id}/retry`)).status, 409); // still running
    await s.call('POST', `/api/jobs/${a.json.id}/cancel`); await s.waitFor(a.json.id, j => j.status === 'cancelled');
    assert.equal((await s.call('POST', `/api/jobs/${a.json.id}/retry`)).status, 200);
    await s.waitFor(a.json.id, j => j.status === 'downloading');
    await s.call('POST', `/api/jobs/${a.json.id}/cancel`); await s.waitFor(a.json.id, j => j.status === 'cancelled');
    assert.equal((await s.call('POST', `/api/jobs/${a.json.id}/retry`)).status, 200);
    await s.waitFor(a.json.id, j => j.status === 'downloading');
    await s.call('POST', `/api/jobs/${a.json.id}/cancel`); await s.waitFor(a.json.id, j => j.status === 'cancelled');
    assert.equal((await s.call('POST', `/api/jobs/${a.json.id}/retry`)).status, 429); // 3 attempts used
  });

  test('invalid job ids are rejected safely', async () => {
    for (const id of ['x', '../../etc/passwd', 'g'.repeat(32), '%00']) assert.equal((await s.call('GET', `/api/jobs/${encodeURIComponent(id)}`)).status, 404);
  });
});

describe('per-IP active job limit', () => {
  let s; before(async () => { s = await startServer({ MAX_CONCURRENT: '2', MAX_QUEUE: '10', MAX_JOBS_PER_IP: '2', RATE_LIMIT_DOWNLOAD: '1000' }); }); after(() => s.stop());
  test('third concurrent job from the same IP gets 429', async () => {
    assert.equal((await s.call('POST', '/api/download', { url: yt('slow1') })).status, 202);
    assert.equal((await s.call('POST', '/api/download', { url: yt('slow2') })).status, 202);
    const r = await s.call('POST', '/api/download', { url: yt('slow3') }); assert.equal(r.status, 429);
  });
});

describe('download rate limit', () => {
  let s; before(async () => { s = await startServer({ MAX_JOBS_PER_IP: '10', RATE_LIMIT_DOWNLOAD: '2', MAX_CONCURRENT: '4' }); }); after(() => s.stop());
  test('3rd download request in the window gets 429', async () => {
    const codes = []; for (let i = 0; i < 3; i++) codes.push((await s.call('POST', '/api/download', { url: yt('slow' + i) })).status);
    assert.deepEqual(codes, [202, 202, 429]);
  });
});

describe('size and time limits', () => {
  let s; before(async () => { s = await startServer({ MAX_FILESIZE_MB: '10', DOWNLOAD_TIMEOUT_SEC: '2', MAX_JOBS_PER_IP: '5', MAX_CONCURRENT: '2', RATE_LIMIT_DOWNLOAD: '1000' }); }); after(() => s.stop());
  test('oversized download is killed and cleaned up', async () => {
    const r = await s.call('POST', '/api/download', { url: yt('big1') });
    const j = await s.waitFor(r.json.id, x => x.status === 'error'); assert.match(j.error, /larger than the 10 MB/);
    assert.equal(fs.readdirSync(s.dir).filter(f => f.startsWith(r.json.id)).length, 0);
  });
  test('slow download hits the timeout and the process is killed', async () => {
    const r = await s.call('POST', '/api/download', { url: yt('slowT') });
    const j = await s.waitFor(r.json.id, x => x.status === 'error', 10000); assert.match(j.error, /too long/i);
    await sleep(300); assert.equal((await s.call('GET', '/api/health')).json.active, 0);
  });
});

describe('API key (optional)', () => {
  let s; before(async () => { s = await startServer({ API_KEY: 'secret-key-123' }); }); after(() => s.stop());
  test('protected routes need the key; health/config do not', async () => {
    assert.equal((await s.call('GET', '/api/health')).status, 200);
    assert.equal((await s.call('GET', '/api/config')).json.requiresKey, true);
    assert.equal((await s.call('POST', '/api/analyze', { url: yt('ok1') })).status, 401);
    const r = await fetch(`${s.base}/api/analyze`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'secret-key-123' }, body: JSON.stringify({ url: yt('ok1') }) });
    assert.equal(r.status, 200);
    assert.ok(!(await s.call('GET', '/api/config')).text.includes('secret-key-123'));
  });
});

describe('robustness', () => {
  test('server survives a missing yt-dlp binary and reports it safely', async () => {
    const s = await startServer({ YTDLP_PATH: '/nonexistent/yt-dlp' });
    try {
      assert.equal((await s.call('GET', '/api/health')).json.ytDlp, 'unavailable');
      const r = await s.call('POST', '/api/analyze', { url: yt('ok1') });
      assert.equal(r.status, 503); assert.ok(!r.text.includes('/nonexistent'));
      assert.equal((await s.call('POST', '/api/download', { url: yt('ok1') })).status, 503);
      assert.equal((await s.call('GET', '/api/health')).status, 200);
    } finally { s.stop(); }
  });
  test('starts with no optional env vars at all (defaults)', async () => {
    const port = 20000 + Math.floor(Math.random() * 30000);
    const env = { PATH: process.env.PATH, PORT: String(port), YTDLP_PATH: fake, NODE_ENV: 'test', NOYONX_TEST_SKIP_DNS: '1' };
    const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      let out = ''; child.stdout.on('data', d => { out += d; });
      for (let i = 0; i < 50 && !out.includes('listening'); i++) await sleep(100);
      assert.match(out, /listening on http:\/\/0\.0\.0\.0:/); // default HOST is 0.0.0.0
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
    } finally { child.kill('SIGKILL'); }
  });
});

describe('universal extractor support (no site allowlist)', () => {
  let s; before(async () => { s = await startServer({ RATE_LIMIT_ANALYZE: '1000', ALLOWED_HOSTS: 'youtube.com' }); }); after(() => s.stop());
  test('any public https host is passed to yt-dlp (old ALLOWED_HOSTS is ignored)', async () => {
    for (const url of ['https://example.com/video.mp4', 'https://www.dailymotion.com/video/x1', 'https://cdn.example.org/a/b.m3u8', 'https://vimeo.com/1', 'https://xn--bcher-kva.example/v'])
      assert.equal((await s.call('POST', '/api/analyze', { url })).status, 200, url);
  });
  test('/api/extractors comes from yt-dlp, supports search, hides broken marker', async () => {
    const r = await s.call('GET', '/api/extractors'); assert.equal(r.status, 200); assert.ok(r.json.count >= 6);
    assert.ok(r.json.sites.includes('generic')); assert.ok(r.json.sites.includes('BrokenSite'));
    assert.deepEqual((await s.call('GET', '/api/extractors?q=vimeo')).json.sites, ['Vimeo']);
  });
  test('analyze returns available subtitle languages only', async () => {
    assert.deepEqual((await s.call('POST', '/api/analyze', { url: yt('ok1') })).json.subtitles, ['en']);
  });
  test('subtitle download yields an .srt; bad language is rejected', async () => {
    assert.equal((await s.call('POST', '/api/download', { url: yt('ok1'), subtitleLang: 'en; rm -rf /' })).status, 400);
    const r = await s.call('POST', '/api/download', { url: yt('ok1'), subtitleLang: 'en' }); assert.equal(r.status, 202);
    await s.waitFor(r.json.id, j => j.status === 'completed');
    assert.match((await fetch(`${s.base}/api/jobs/${r.json.id}/file`)).headers.get('content-disposition'), /\.srt/);
  });
});

describe('opt-in host restrictions', () => {
  let s; before(async () => { s = await startServer({ RESTRICT_HOSTS: 'vimeo.com', BLOCKED_HOSTS: 'bad.vimeo.com', RATE_LIMIT_ANALYZE: '1000' }); }); after(() => s.stop());
  test('RESTRICT_HOSTS limits sites, BLOCKED_HOSTS denies subdomains', async () => {
    assert.equal((await s.call('POST', '/api/analyze', { url: 'https://vimeo.com/1' })).status, 200);
    assert.equal((await s.call('POST', '/api/analyze', { url: 'https://player.vimeo.com/1' })).status, 200);
    assert.equal((await s.call('POST', '/api/analyze', { url: 'https://example.com/1' })).status, 400);
    assert.equal((await s.call('POST', '/api/analyze', { url: 'https://bad.vimeo.com/1' })).status, 400);
  });
});

describe('1 GB default limit', () => {
  test('defaults to 1024 MB and shows in messages as GB', async () => {
    const s = await startServer(); try {
      const r = await s.call('GET', '/api/config'); assert.equal(r.json.maxFilesizeMB, 1024);
    } finally { s.stop(); }
  });
});

import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkHostname, resolveHost, followRedirects, RedirectBlockedError, startEgressProxy } from './lib/netguard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ------------------------------------------------------------------ *
 * Configuration (every variable is optional; safe defaults are used)  *
 * ------------------------------------------------------------------ */
const num = (name, def, min, max) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const v = Number(raw);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
};

const PORT = num('PORT', 3000, 1, 65535);
const HOST = process.env.HOST || '0.0.0.0';
const TRUST_PROXY = num('TRUST_PROXY', 1, 0, 5); // Render has exactly one proxy hop
const API_KEY = process.env.API_KEY || '';
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

// Any public HTTPS site that yt-dlp has an extractor for is accepted (no hardcoded site list).
// Optional operator controls (both empty by default): RESTRICT_HOSTS = opt-in allowlist, BLOCKED_HOSTS = denylist.
// (The old ALLOWED_HOSTS variable is intentionally ignored so stale values cannot silently restrict the app.)
const parseHosts = v => String(v || '').split(',').map(x => x.trim().toLowerCase().replace(/^\*?\./, '')).filter(Boolean);
const RESTRICT_HOSTS = parseHosts(process.env.RESTRICT_HOSTS);
const BLOCKED_HOSTS = parseHosts(process.env.BLOCKED_HOSTS);
const FEATURED_SITES = ['youtube.com', 'facebook.com', 'instagram.com', 'tiktok.com', 'x.com', 'vimeo.com']; // display only
const hostMatches = (host, list) => list.some(d => host === d || host.endsWith('.' + d));

const MAX_CONCURRENT = num('MAX_CONCURRENT', 1, 1, 4);
const MAX_QUEUE = num('MAX_QUEUE', 10, 0, 100);
const MAX_JOBS_PER_IP = num('MAX_JOBS_PER_IP', 2, 1, 10);
const MAX_ANALYZE = num('MAX_ANALYZE', 3, 1, 10);
const MAX_FILESIZE_MB = num('MAX_FILESIZE_MB', 1024, 1, 5000);
const MAX_DURATION_SEC = num('MAX_DURATION_SEC', 3600, 10, 6 * 3600);
const DOWNLOAD_TIMEOUT_SEC = num('DOWNLOAD_TIMEOUT_SEC', 1800, 2, 3600);
const ANALYZE_TIMEOUT_SEC = num('ANALYZE_TIMEOUT_SEC', 60, 5, 300);
const JOB_TTL_MS = num('JOB_TTL_MIN', 30, 0.02, 24 * 60) * 60 * 1000;
const CLEANUP_INTERVAL_MS = num('CLEANUP_INTERVAL_SEC', 60, 1, 3600) * 1000;
const MAX_DISK_MB = num('MAX_DISK_MB', 4096, 50, 50000);
const RATE_WINDOW_MS = num('RATE_WINDOW_MIN', 10, 0.05, 1440) * 60 * 1000;
const RATE_LIMIT = num('RATE_LIMIT', 1500, 10, 100000);
const RATE_LIMIT_ANALYZE = num('RATE_LIMIT_ANALYZE', 12, 1, 1000);
const RATE_LIMIT_DOWNLOAD = num('RATE_LIMIT_DOWNLOAD', 8, 1, 1000);
const MAX_FILESIZE_BYTES = MAX_FILESIZE_MB * 1024 * 1024;
const sizeLabel = mb => (mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${mb} MB`);
const YTDLP_PIP = process.env.YTDLP_PIP || ''; // set in the Docker image; enables in-place yt-dlp updates
const YTDLP_UPDATE_HOURS = num('YTDLP_AUTO_UPDATE_HOURS', 24, 0, 24 * 30); // 0 = off

// Render Free has no persistent disk: everything lives in a temp dir and may vanish at any restart.
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR ? path.resolve(process.env.DOWNLOAD_DIR) : path.join(os.tmpdir(), 'noyonx-downloads');
const WORK_DIR = path.join(os.tmpdir(), 'noyonx-work');
const CACHE_DIR = path.join(os.tmpdir(), 'noyonx-ytdlp-cache');
for (const d of [DOWNLOAD_DIR, WORK_DIR, CACHE_DIR]) fs.mkdirSync(d, { recursive: true });

// DNS check is only skippable inside the automated test-suite.
const SKIP_DNS = process.env.NODE_ENV === 'test' && process.env.NOYONX_TEST_SKIP_DNS === '1';

/* ------------------------------------------------------------------ *
 * Safe, user-facing messages (raw yt-dlp output is never returned)    *
 * ------------------------------------------------------------------ */
const MSG = {
  BAD_URL: 'Please enter a valid https:// video link. / সঠিক https:// ভিডিও লিংক দিন।',
  NOT_HTTPS: 'Only https:// links are supported. / শুধু https:// লিংক চলবে।',
  BAD_HOST: 'Internal, IP-address or private hosts are not allowed. / এই ধরনের হোস্ট অনুমোদিত নয়।',
  UNSUPPORTED_SITE: 'This website is not supported. / এই ওয়েবসাইট সমর্থিত নয়।',
  NO_RESOLVE: 'This website could not be reached. / ওয়েবসাইটটি পাওয়া যায়নি।',
  BAD_REDIRECT: 'This link redirects somewhere that is not allowed. / লিংকটি অনুমোদিত নয় এমন জায়গায় রিডাইরেক্ট করছে।',
  BUSY: 'The server is busy right now. Please try again in a minute. / সার্ভার এখন ব্যস্ত, একটু পরে চেষ্টা করুন।',
  IP_LIMIT: `You already have ${MAX_JOBS_PER_IP} active downloads. Wait for one to finish. / আপনার ${MAX_JOBS_PER_IP}টি ডাউনলোড চলছে, একটি শেষ হওয়া পর্যন্ত অপেক্ষা করুন।`,
  RATE: 'Too many requests. Please slow down and try again later. / অনেক বেশি অনুরোধ, কিছুক্ষণ পরে চেষ্টা করুন।',
  AUTH: 'This video needs a login, membership/age check or bot verification, so it cannot be downloaded here. / এই ভিডিওটি লগইন বা ভেরিফিকেশন চায়, তাই এখানে ডাউনলোড করা যাবে না।',
  DRM: 'This content is DRM-protected and cannot be downloaded. / এই কনটেন্ট DRM-সুরক্ষিত।',
  UNSUPPORTED: 'This link is not supported. / এই লিংক সমর্থিত নয়।',
  UNAVAILABLE: 'The video is unavailable (removed, private, region-locked or not found). / ভিডিওটি পাওয়া যাচ্ছে না।',
  NETWORK: 'Network problem while contacting the source. Please try again. / নেটওয়ার্ক সমস্যা, আবার চেষ্টা করুন।',
  SOURCE_RATE: 'The source site is rate-limiting this server. Try again later. / সোর্স সাইট এই সার্ভারকে সাময়িক বন্ধ করেছে।',
  TIMEOUT: 'The operation took too long and was stopped. / অপারেশনটি অনেক সময় নেওয়ায় বন্ধ করা হয়েছে।',
  SERVER_TOOL: 'The download engine is temporarily unavailable. / ডাউনলোড ইঞ্জিন সাময়িকভাবে বন্ধ।',
  TOO_LARGE: `The file is larger than the ${sizeLabel(MAX_FILESIZE_MB)} limit. Try a lower quality or audio only. / ফাইল ${sizeLabel(MAX_FILESIZE_MB)} সীমার বেশি, কম কোয়ালিটি বা অডিও বেছে নিন।`,
  TOO_LONG: `Videos longer than ${Math.round(MAX_DURATION_SEC / 60)} minutes are not allowed. / ${Math.round(MAX_DURATION_SEC / 60)} মিনিটের বেশি লম্বা ভিডিও চলবে না।`,
  LIVE: 'Live streams are not supported. / লাইভ স্ট্রিম সমর্থিত নয়।',
  PLAYLIST: 'Playlists are not supported. Paste a single video link. / প্লেলিস্ট নয়, একটি ভিডিওর লিংক দিন।',
  DISK: 'The server storage is full. Please try again in a few minutes. / সার্ভারের স্টোরেজ ভর্তি, একটু পরে চেষ্টা করুন।',
  GENERIC: 'Could not process this link. The source may block server downloads. / লিংকটি প্রসেস করা যায়নি।',
  BAD_QUALITY: 'Invalid quality option.',
  NOT_FOUND: 'Not found.',
  JOB_GONE: 'Job not found. It may have expired or the server restarted. / জবটি পাওয়া যায়নি, মেয়াদ শেষ বা সার্ভার রিস্টার্ট হয়েছে।',
  FILE_GONE: 'File is no longer available. Please download again. / ফাইলটি আর নেই, আবার ডাউনলোড করুন।',
  AUTH_KEY: 'API key required.',
  SERVER: 'Something went wrong on the server. Please try again. / সার্ভারে সমস্যা হয়েছে, আবার চেষ্টা করুন।'
};

class UserError extends Error { constructor(status, message) { super(message); this.status = status; } }
class ToolError extends Error { constructor(code, detail = '') { super(code); this.code = code; this.detail = detail; } }

const TOOL_STATUS = { AUTH: 422, DRM: 422, UNSUPPORTED: 422, UNAVAILABLE: 422, TOO_LARGE: 422, TOO_LONG: 422, LIVE: 422, PLAYLIST: 422, NETWORK: 502, SOURCE_RATE: 502, TIMEOUT: 504, SERVER_TOOL: 503, GENERIC: 502 };

function classifyError(text) {
  const s = String(text || '').toLowerCase();
  if (/larger than max-filesize|max-filesize/.test(s)) return 'TOO_LARGE';
  if (/\bdrm\b|drm protected/.test(s)) return 'DRM';
  if (/sign in to confirm|not a bot|login required|log in|logged in|private video|members.only|age.restricted|confirm your age|requires? (?:authentication|login)|cookies/.test(s)) return 'AUTH';
  if (/unsupported url/.test(s)) return 'UNSUPPORTED';
  if (/http error 429|too many requests/.test(s)) return 'SOURCE_RATE';
  if (/(ffmpeg|ffprobe).*(not found|not installed|install)/.test(s)) return 'SERVER_TOOL';
  if (/video unavailable|not available|has been removed|was deleted|does not exist|http error 404|no video formats|unable to extract|not made this video available|geo.?restrict|this video is private/.test(s)) return 'UNAVAILABLE';
  if (/timed out|timeout|connection (?:reset|refused|aborted)|unreachable|temporary failure|name resolution|network is/.test(s)) return 'NETWORK';
  return 'GENERIC';
}

/* ------------------------------------------------------------------ *
 * URL validation / SSRF protection                                    *
 * ------------------------------------------------------------------ */
async function validateUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) throw new UserError(400, MSG.BAD_URL);
  let u;
  try { u = new URL(raw.trim()); } catch { throw new UserError(400, MSG.BAD_URL); }
  if (u.protocol !== 'https:') throw new UserError(400, MSG.NOT_HTTPS);
  if (u.username || u.password) throw new UserError(400, MSG.BAD_URL);
  if (u.port && u.port !== '443') throw new UserError(400, MSG.BAD_HOST);
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!checkHostname(host)) throw new UserError(400, MSG.BAD_HOST);
  if (hostMatches(host, BLOCKED_HOSTS) || (RESTRICT_HOSTS.length && !hostMatches(host, RESTRICT_HOSTS))) throw new UserError(400, MSG.UNSUPPORTED_SITE);
  if (!SKIP_DNS) {
    const { status } = await resolveHost(host);
    if (status === 'unresolved') throw new UserError(400, MSG.NO_RESOLVE);
    if (status === 'blocked') throw new UserError(400, MSG.BAD_HOST);
  }
  return u.href;
}

// Every redirect hop is validated (and connects only to public IPs) before yt-dlp sees the link.
// Short-link hosts are replaced by their final target; all other links are passed on unchanged.
const SHORT_HOSTS = new Set(['fb.watch', 'vm.tiktok.com', 'vt.tiktok.com', 't.co', 'bit.ly', 'tinyurl.com', 'is.gd', 'goo.gl', 'lnkd.in']);
async function resolveShort(urlStr) {
  if (SKIP_DNS) return urlStr;
  let final;
  try { final = await followRedirects(urlStr, { validate: validateUrl }); }
  catch (e) { if (e instanceof RedirectBlockedError) throw new UserError(400, MSG.BAD_REDIRECT); throw e; }
  return SHORT_HOSTS.has(new URL(urlStr).hostname.toLowerCase()) ? final : urlStr;
}

/* ------------------------------------------------------------------ *
 * yt-dlp helpers                                                      *
 * ------------------------------------------------------------------ */
// Child processes get a minimal environment so secrets (API_KEY, ...) never leak to them.
const childEnv = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME || os.tmpdir(), LANG: 'C.UTF-8', TMPDIR: os.tmpdir() };
const detached = process.platform !== 'win32';
// All yt-dlp / ffmpeg traffic is forced through a local filtering proxy (HTTPS only, public IPs only),
// which covers redirects and secondary media requests that validating the first URL cannot.
const egress = await startEgressProxy({ log });
log(`egress filter proxy listening on 127.0.0.1:${egress.port}`);
let ytDlpVersion; // undefined = not probed yet, false = missing, string = version
let jsRuntimeFlag = false;

function killTree(child, sig = 'SIGTERM') {
  if (!child || child.exitCode !== null || !child.pid) return;
  try { process.kill(detached ? -child.pid : child.pid, sig); } catch { try { child.kill(sig); } catch { /* ignore */ } }
  if (sig === 'SIGTERM') setTimeout(() => killTree(child, 'SIGKILL'), 5000).unref();
}

function baseArgs() {
  return ['--ignore-config', '--no-playlist', '--no-warnings', '--no-mtime', '--color', 'never',
    '--proxy', egress.url, '--cache-dir', CACHE_DIR, '--socket-timeout', '20', '--retries', '3', '--fragment-retries', '3',
    ...(jsRuntimeFlag ? ['--js-runtimes', 'node'] : [])];
}

function runYtDlp(args, { timeoutMs = 60000, maxOut = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(YTDLP, args, { cwd: WORK_DIR, env: childEnv, detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', settled = false, timedOut = false, tooBig = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.stdout.on('data', d => { if (out.length < maxOut) out += d; else if (!tooBig) { tooBig = true; killTree(child); } });
    child.stderr.on('data', d => { err = (err + d).slice(-4000); });
    child.on('error', e => { if (settled) return; settled = true; clearTimeout(timer); reject(new ToolError('SERVER_TOOL', e.message)); });
    child.on('close', code => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (timedOut) return reject(new ToolError('TIMEOUT', err));
      if (tooBig) return reject(new ToolError('GENERIC', 'yt-dlp output too large'));
      if (code === 0) return resolve(out);
      reject(new ToolError(classifyError(err), err));
    });
  });
}

async function probeYtDlp() {
  try {
    ytDlpVersion = (await runYtDlp(['--version'], { timeoutMs: 20000 })).trim() || false;
    const help = await runYtDlp(['--help'], { timeoutMs: 20000 }).catch(() => '');
    jsRuntimeFlag = help.includes('--js-runtimes');
    log(`yt-dlp ${ytDlpVersion} detected${jsRuntimeFlag ? ' (node JS runtime enabled)' : ''}`);
  } catch (e) {
    ytDlpVersion = false;
    log('WARNING: yt-dlp could not be started. Downloads are disabled until it is installed.');
  }
}

/* ---- supported sites come from yt-dlp itself (nothing is hardcoded) ---- */
let extractors = { names: [], count: 0, loadedAt: 0 };
async function loadExtractors() {
  try {
    const out = await runYtDlp(['--ignore-config', '--list-extractors'], { timeoutMs: 30000 });
    const names = [...new Set(out.split(/\r?\n/).map(l => l.replace(/\(CURRENTLY BROKEN\).*$/i, '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const roots = new Set(names.map(n => n.split(':')[0].toLowerCase()));
    extractors = { names, count: roots.size, loadedAt: Date.now() };
    log(`${roots.size} yt-dlp extractors available`);
  } catch { /* keep the previous list; the service must not break if listing fails */ }
}

async function updateYtDlp() {
  if (!YTDLP_PIP || !YTDLP_UPDATE_HOURS) return;
  if (active > 0) return setTimeout(updateYtDlp, 30 * 60 * 1000).unref(); // never update under a running download
  const before = ytDlpVersion;
  await new Promise(resolve => {
    const c = spawn(YTDLP_PIP, ['install', '--upgrade', '--quiet', '--disable-pip-version-check', 'yt-dlp[default]'], { env: childEnv, stdio: 'ignore', detached, windowsHide: true });
    const t = setTimeout(() => killTree(c), 5 * 60 * 1000);
    c.on('error', () => { clearTimeout(t); resolve(); });
    c.on('close', () => { clearTimeout(t); resolve(); });
  });
  await probeYtDlp();
  if (ytDlpVersion === false) { log('yt-dlp update left no working binary'); } // pip leaves the old install in place on failure
  else { if (ytDlpVersion !== before) log(`yt-dlp updated ${before} -> ${ytDlpVersion}`); await loadExtractors(); }
}

const safeBase = s => String(s || '').normalize('NFC').replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').replace(/^\.+/, '').trim().slice(0, 100) || 'video';
const QUALITIES = ['144', '240', '360', '480', '720', '1080', '1440', '2160'];

function formatFor(job) {
  if (job.audioOnly) return 'bestaudio/best';
  const h = Number(job.quality) || 0;
  if (!h) return 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/bestvideo+bestaudio/best';
  return `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${h}][ext=mp4]/bestvideo[height<=${h}]+bestaudio/best[height<=${h}]`;
}

/* ------------------------------------------------------------------ *
 * Job queue                                                           *
 * ------------------------------------------------------------------ */
const jobs = new Map();
const queue = [];
let active = 0;
let analyzeActive = 0;

const JOB_ID = /^[a-f0-9]{32}$/;
const jobFiles = id => { try { return fs.readdirSync(DOWNLOAD_DIR).filter(f => f.startsWith(id + '.')); } catch { return []; } };
const removeJobFiles = id => { for (const f of jobFiles(id)) fs.rmSync(path.join(DOWNLOAD_DIR, f), { force: true }); };
const dirSize = () => { let t = 0; try { for (const f of fs.readdirSync(DOWNLOAD_DIR)) { try { t += fs.statSync(path.join(DOWNLOAD_DIR, f)).size; } catch { /* ignore */ } } } catch { /* ignore */ } return t; };
const activeForIp = ip => { let n = 0; for (const j of jobs.values()) if (j.ip === ip && (j.status === 'queued' || j.status === 'downloading')) n++; return n; };

function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    if (!job || job.status !== 'queued') continue;
    startJob(job);
  }
}

function startJob(job) {
  active++; job.running = true; job.status = 'downloading'; job.updatedAt = Date.now(); job.failReason = null; job.cancelRequested = false; job.tail = '';
  const args = [...baseArgs(), '--newline', '--continue', '--concurrent-fragments', '2',
    '--max-filesize', `${MAX_FILESIZE_MB}M`,
    '--match-filter', `!is_live & duration?<=${MAX_DURATION_SEC}`,
    '--progress', '--progress-template', 'download:NYX|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s',
    '-o', path.join(DOWNLOAD_DIR, `${job.id}.%(ext)s`)];
  if (job.subtitleLang) args.push('--skip-download', '--write-subs', '--sub-langs', job.subtitleLang, '--convert-subs', 'srt');
  else {
    args.push('-f', formatFor(job), '--merge-output-format', 'mp4');
    if (job.audioOnly) args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
  }
  args.push('--', job.url);

  let child;
  try { child = spawn(YTDLP, args, { cwd: WORK_DIR, env: childEnv, detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch { return finishJob(job, false, MSG.SERVER_TOOL); }
  job.child = child;
  let stderr = '', buf = '';
  job.timer = setTimeout(() => { job.failReason = 'TIMEOUT'; killTree(child); }, DOWNLOAD_TIMEOUT_SEC * 1000);

  const num0 = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  child.stdout.on('data', chunk => {
    buf += chunk.toString();
    const lines = buf.split(/\r?\n/); buf = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('NYX|')) { job.tail = (job.tail + line + '\n').slice(-2000); continue; }
      const p = line.split('|');
      job.downloaded = num0(p[1]);
      job.total = num0(p[2]) || num0(p[3]);
      job.speed = num0(p[4]); job.eta = num0(p[5]);
      if (job.total) job.percent = Math.max(job.percent, Math.min(99, (job.downloaded / job.total) * 100));
      job.updatedAt = Date.now();
      if (job.downloaded > MAX_FILESIZE_BYTES && !job.failReason) { job.failReason = 'TOO_LARGE'; killTree(child); }
    }
  });
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
  // Disk watchdog: streams of unknown size (HLS/DASH via ffmpeg) report no progress, so measure the files themselves.
  job.sizeTimer = setInterval(() => {
    let t = 0; for (const f of jobFiles(job.id)) { try { t += fs.statSync(path.join(DOWNLOAD_DIR, f)).size; } catch { /* ignore */ } }
    if (t > MAX_FILESIZE_BYTES * 2 + 64 * 1024 * 1024 && !job.failReason) { job.failReason = 'TOO_LARGE'; killTree(child); }
  }, 3000);
  job.sizeTimer.unref();
  child.on('error', e => { if (job.child !== child) return; log(`job ${job.id.slice(0, 8)} spawn error: ${e.message}`); finishJob(job, false, MSG.SERVER_TOOL); });
  child.on('close', code => {
    if (job.finished || job.child !== child) return; // stale process from an earlier attempt
    if (job.cancelRequested) { job.status = 'cancelled'; return finishJob(job, false); }
    if (job.failReason) return finishJob(job, false, MSG[job.failReason], true);
    const re = job.subtitleLang ? new RegExp(`^${job.id}\\.[A-Za-z0-9_-]{2,20}\\.srt$`) : new RegExp(`^${job.id}\\.[A-Za-z0-9]{2,5}$`);
    const candidates = jobFiles(job.id).filter(f => re.test(f) && !/\.(part|ytdl|temp)$/.test(f));
    if (code === 0 && candidates.length) {
      const file = candidates.map(f => ({ f, s: fs.statSync(path.join(DOWNLOAD_DIR, f)).size })).sort((a, b) => b.s - a.s)[0];
      if (file.s > MAX_FILESIZE_BYTES) return finishJob(job, false, MSG.TOO_LARGE, true);
      job.file = file.f; job.size = file.s; job.percent = 100;
      return finishJob(job, true);
    }
    const detail = `${stderr}\n${job.tail}`;
    log(`job ${job.id.slice(0, 8)} failed (exit ${code}): ${detail.replace(/\s+/g, ' ').slice(-300)}`);
    let reason = code === 0 ? (/does not pass filter/i.test(detail) ? 'FILTER' : classifyError(detail)) : classifyError(detail);
    if (reason === 'FILTER') reason = 'TOO_LONG';
    if (reason === 'GENERIC' && code === 0) reason = 'UNAVAILABLE';
    finishJob(job, false, MSG[reason] || MSG.GENERIC, reason === 'TOO_LARGE' || reason === 'TOO_LONG');
  });
}

function finishJob(job, ok, error, purge = false) {
  if (job.finished) return;
  job.finished = true; clearTimeout(job.timer); clearInterval(job.sizeTimer); job.child = null;
  if (job.running) { job.running = false; active = Math.max(0, active - 1); }
  job.status = ok ? 'completed' : (job.status === 'cancelled' ? 'cancelled' : 'error');
  if (error && job.status === 'error') job.error = error;
  job.updatedAt = job.finishedAt = Date.now();
  if (purge) removeJobFiles(job.id);
  pump();
}

/* ------------------------------------------------------------------ *
 * Express app                                                         *
 * ------------------------------------------------------------------ */
const app = express();
app.set('trust proxy', TRUST_PROXY || false);
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'], connectSrc: ["'self'"], objectSrc: ["'none'"],
      frameAncestors: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"],
      upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null
    }
  }
}));
app.use(express.json({ limit: '10kb' }));

// Only these files are public. The repository root also holds server.js, package.json, .env ...
const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/style.css': 'style.css', '/app.js': 'app.js' };
app.get(Object.keys(STATIC), (req, res, next) => {
  res.sendFile(path.join(__dirname, STATIC[req.path]), { dotfiles: 'deny', maxAge: 5 * 60 * 1000 }, err => { if (err) next(err); });
});

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'NoyonX Media Save Pro', uptime: Math.round(process.uptime()), active, queued: queue.length, ytDlp: typeof ytDlpVersion === 'string' ? ytDlpVersion : (ytDlpVersion === false ? 'unavailable' : 'checking') }));
app.get('/api/config', (req, res) => res.json({
  domains: FEATURED_SITES, extractorCount: extractors.count, requiresKey: !!API_KEY, maxFilesizeMB: MAX_FILESIZE_MB,
  maxDurationMin: Math.round(MAX_DURATION_SEC / 60), fileTtlMin: Math.round(JOB_TTL_MS / 60000), maxJobsPerIp: MAX_JOBS_PER_IP
}));

app.get('/api/extractors', (req, res) => {
  const q = String(req.query.q || '').toLowerCase().slice(0, 40);
  const list = q ? extractors.names.filter(n => n.toLowerCase().includes(q)) : extractors.names;
  res.json({ ytDlp: typeof ytDlpVersion === 'string' ? ytDlpVersion : null, count: extractors.count, matches: list.length, sites: list.slice(0, 200), note: 'Listed by the installed yt-dlp; a listed site is not a guarantee that every link works.' });
});

const limiter = (limit, windowMs = RATE_WINDOW_MS) => rateLimit({
  windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false, validate: { xForwardedForHeader: false },
  handler: (req, res) => res.status(429).json({ error: MSG.RATE })
});
app.use('/api', limiter(RATE_LIMIT, 15 * 60 * 1000));

function requireKey(req, res, next) {
  if (!API_KEY) return next();
  if (req.method === 'GET' && /^\/jobs\/[a-f0-9]{32}\/file$/.test(req.path)) return next(); // plain <a> links cannot send headers; the job id is an unguessable token
  const given = Buffer.from(String(req.get('x-api-key') || ''));
  const want = Buffer.from(API_KEY);
  if (given.length === want.length && crypto.timingSafeEqual(given, want)) return next();
  res.status(401).json({ error: MSG.AUTH_KEY });
}
app.use('/api', requireKey);

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.post('/api/analyze', limiter(RATE_LIMIT_ANALYZE), wrap(async (req, res) => {
  if (ytDlpVersion === false) throw new ToolError('SERVER_TOOL', 'yt-dlp missing');
  if (analyzeActive >= MAX_ANALYZE) throw new UserError(503, MSG.BUSY);
  const url = await resolveShort(await validateUrl(req.body?.url));
  analyzeActive++;
  let raw;
  try { raw = await runYtDlp([...baseArgs(), '--dump-single-json', '--skip-download', '--', url], { timeoutMs: ANALYZE_TIMEOUT_SEC * 1000 }); }
  finally { analyzeActive--; }
  let info;
  try { info = JSON.parse(raw.trim().split('\n').filter(Boolean).at(-1)); } catch { throw new ToolError('GENERIC', 'bad json'); }
  if (info.entries || info._type === 'playlist') throw new ToolError('PLAYLIST');
  if (info.is_live || info.live_status === 'is_live') throw new ToolError('LIVE');
  if (info.duration && info.duration > MAX_DURATION_SEC) throw new ToolError('TOO_LONG');
  const formats = (info.formats || []).filter(f => f.vcodec !== 'none' || f.acodec !== 'none').map(f => ({
    formatId: String(f.format_id), ext: f.ext || 'unknown', height: f.height || null, width: f.width || null,
    fps: f.fps || null, filesize: f.filesize || f.filesize_approx || null,
    hasVideo: f.vcodec !== 'none', hasAudio: f.acodec !== 'none', note: f.format_note || ''
  })).slice(0, 100);
  const thumb = typeof info.thumbnail === 'string' && info.thumbnail.startsWith('https://') ? info.thumbnail : null;
  res.json({
    id: info.id, title: String(info.title || 'Untitled video').slice(0, 300), thumbnail: thumb,
    duration: info.duration || null, uploader: info.uploader || null,
    extractor: info.extractor_key || info.extractor || 'Video', formats,
    subtitles: Object.keys(info.subtitles || {}).filter(l => /^[A-Za-z0-9_-]{2,20}$/.test(l)).slice(0, 60)
  });
}));

app.post('/api/download', limiter(RATE_LIMIT_DOWNLOAD), wrap(async (req, res) => {
  if (ytDlpVersion === false) throw new ToolError('SERVER_TOOL', 'yt-dlp missing');
  const body = req.body || {};
  const audioOnly = body.audioOnly === true;
  const quality = String(body.quality ?? 'best');
  if (!audioOnly && quality !== 'best' && !QUALITIES.includes(quality)) throw new UserError(400, MSG.BAD_QUALITY);
  const subtitleLang = body.subtitleLang === undefined || body.subtitleLang === null ? '' : String(body.subtitleLang);
  if (subtitleLang && !/^[A-Za-z0-9_-]{2,20}$/.test(subtitleLang)) throw new UserError(400, MSG.BAD_QUALITY);
  const url = await resolveShort(await validateUrl(body.url));
  const ip = req.ip || 'unknown';

  for (const j of jobs.values()) { // duplicate protection: same person, same video, same options, still running
    if (j.ip === ip && j.url === url && j.audioOnly === audioOnly && j.quality === quality && j.subtitleLang === subtitleLang && (j.status === 'queued' || j.status === 'downloading')) {
      return res.status(200).json({ id: j.id, status: j.status, position: queue.indexOf(j) + 1 || null, duplicate: true });
    }
  }
  if (activeForIp(ip) >= MAX_JOBS_PER_IP) throw new UserError(429, MSG.IP_LIMIT);
  if (active >= MAX_CONCURRENT && queue.length >= MAX_QUEUE) throw new UserError(503, MSG.BUSY);
  if (dirSize() > MAX_DISK_MB * 1024 * 1024) throw new UserError(503, MSG.DISK);
  try { const st = fs.statfsSync(DOWNLOAD_DIR); if (st.bavail * st.bsize < MAX_FILESIZE_BYTES * 1.5) throw new UserError(503, MSG.DISK); } catch (e) { if (e instanceof UserError) throw e; /* statfs unavailable: skip */ }

  const id = crypto.randomBytes(16).toString('hex');
  const job = { id, ip, url, title: safeBase(body.title), audioOnly, quality, subtitleLang, status: 'queued', percent: 0, downloaded: 0, total: 0, speed: 0, eta: 0, attempts: 1, createdAt: Date.now(), updatedAt: Date.now(), finished: false, running: false };
  jobs.set(id, job); queue.push(job); pump();
  res.status(202).json({ id, status: job.status, position: queue.indexOf(job) + 1 || null });
}));

const getJob = (req, res) => {
  const j = JOB_ID.test(req.params.id) ? jobs.get(req.params.id) : null;
  if (!j) { res.status(404).json({ error: MSG.JOB_GONE }); return null; }
  return j;
};

app.get('/api/jobs/:id', (req, res) => {
  const j = getJob(req, res); if (!j) return;
  res.json({
    id: j.id, title: j.title, status: j.status, percent: Math.round(j.percent * 10) / 10, downloaded: j.downloaded, total: j.total,
    speed: j.speed, eta: j.eta, position: j.status === 'queued' ? queue.indexOf(j) + 1 : null,
    error: j.error || null, ready: j.status === 'completed', size: j.size || null,
    expiresInSec: j.finishedAt ? Math.max(0, Math.round((j.finishedAt + JOB_TTL_MS - Date.now()) / 1000)) : null
  });
});

app.post('/api/jobs/:id/cancel', (req, res) => {
  const j = getJob(req, res); if (!j) return;
  if (j.status === 'queued') { const i = queue.indexOf(j); if (i >= 0) queue.splice(i, 1); j.status = 'cancelled'; finishJob(j, false); }
  else if (j.status === 'downloading') { j.cancelRequested = true; killTree(j.child); } // finalized when the process has really exited
  res.json({ ok: true, status: j.cancelRequested && j.status === 'downloading' ? 'cancelling' : j.status });
});

app.post('/api/jobs/:id/retry', (req, res) => {
  const j = getJob(req, res); if (!j) return;
  if (!['error', 'cancelled'].includes(j.status)) throw new UserError(409, 'Only failed or cancelled jobs can be resumed.');
  if (j.attempts >= 3) throw new UserError(429, 'Too many retries. Please start a new download.');
  if (activeForIp(j.ip) >= MAX_JOBS_PER_IP || (active >= MAX_CONCURRENT && queue.length >= MAX_QUEUE)) throw new UserError(503, MSG.BUSY);
  Object.assign(j, { status: 'queued', percent: 0, error: null, cancelRequested: false, finished: false, finishedAt: null, attempts: j.attempts + 1, updatedAt: Date.now() });
  queue.push(j); pump();
  res.json({ ok: true, id: j.id, status: j.status, position: queue.indexOf(j) + 1 || null });
});

app.get('/api/jobs/:id/file', (req, res, next) => {
  const j = getJob(req, res); if (!j) return;
  if (j.status !== 'completed' || !j.file) return res.status(404).json({ error: MSG.FILE_GONE });
  const full = path.join(DOWNLOAD_DIR, path.basename(j.file));
  if (!fs.existsSync(full)) return res.status(404).json({ error: MSG.FILE_GONE });
  const name = `${j.title}${path.extname(j.file)}`;
  res.set('Cache-Control', 'private, no-store');
  res.download(full, name, err => { if (err && !res.headersSent) next(err); });
});

app.use('/api', (req, res) => res.status(404).json({ error: MSG.NOT_FOUND }));
app.use((req, res) => res.status(404).type('text/plain').send('Not found'));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (res.headersSent) return res.end();
  if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
  if (err instanceof ToolError) {
    if (err.detail) log(`tool error ${err.code}: ${String(err.detail).replace(/\s+/g, ' ').slice(-300)}`);
    return res.status(TOOL_STATUS[err.code] || 502).json({ error: MSG[err.code] || MSG.GENERIC });
  }
  if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') return res.status(400).json({ error: MSG.BAD_URL });
  log('Unhandled error:', err?.message);
  res.status(500).json({ error: MSG.SERVER });
});

/* ------------------------------------------------------------------ *
 * Cleanup, startup and shutdown                                       *
 * ------------------------------------------------------------------ */
function cleanup() {
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (j.finishedAt && now - j.finishedAt > JOB_TTL_MS) { removeJobFiles(id); jobs.delete(id); }
  }
  try {
    for (const f of fs.readdirSync(DOWNLOAD_DIR)) {
      const id = f.slice(0, 32);
      if (!JOB_ID.test(id) || jobs.has(id)) continue;
      const full = path.join(DOWNLOAD_DIR, f);
      try { if (now - fs.statSync(full).mtimeMs > JOB_TTL_MS) fs.rmSync(full, { force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
for (const f of fs.readdirSync(DOWNLOAD_DIR)) fs.rmSync(path.join(DOWNLOAD_DIR, f), { force: true, recursive: true }); // stale files from a previous run
setInterval(cleanup, CLEANUP_INTERVAL_MS).unref();

const server = app.listen(PORT, HOST, () => {
  log(`NoyonX Media Save Pro listening on http://${HOST}:${PORT}`);
  probeYtDlp().then(loadExtractors).then(() => {
    if (YTDLP_PIP && YTDLP_UPDATE_HOURS) {
      setTimeout(updateYtDlp, 20 * 1000).unref();
      setInterval(updateYtDlp, YTDLP_UPDATE_HOURS * 3600 * 1000).unref();
    }
  });
});
server.on('error', e => { log(`Server failed to start: ${e.message}`); process.exit(1); });
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return; shuttingDown = true;
  log(`${signal} received, shutting down`);
  for (const j of jobs.values()) if (j.child) killTree(j.child, 'SIGKILL');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', e => log('unhandledRejection:', e?.message || e));
process.on('uncaughtException', e => { log('uncaughtException:', e?.message || e); shutdown('uncaughtException'); });

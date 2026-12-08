const $ = id => document.getElementById(id);
let analyzed = null, analyzedUrl = '', currentJob = null, poller = null, pollFails = 0, config = {};
const HISTORY_KEY = 'noyonx.history.v1';

const api = async (path, options = {}, timeoutMs = 90000) => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const key = $('apikey')?.value;
    const r = await fetch(path, {
      ...options,
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', ...(key ? { 'x-api-key': key } : {}), ...(options.headers || {}) }
    });
    const data = await r.json().catch(() => ({ error: 'Unexpected server response' }));
    if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('The request took too long. Please try again.');
    if (e instanceof TypeError) throw new Error('Network error. Check your connection and try again.');
    throw e;
  } finally { clearTimeout(timer); }
};

function duration(s) {
  if (!s) return '';
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = String(Math.floor(s % 3600 / 60)).padStart(2, '0'), sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${m}:${sec}` : `${Math.floor(s / 60)}:${sec}`;
}
function bytes(n) {
  if (!n) return 'Size unknown';
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(1)} ${u[i]}`;
}
function clock(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}
function status(t, kind = '') {
  const el = $('status');
  el.textContent = t;
  el.className = 'status' + (kind ? ' ' + kind : '');
}
function setLoading(btn, on) { btn.classList.toggle('loading', on); btn.disabled = on; }

/* ---------- server config (supported sites, limits) ---------- */
const BRANDS = [
  ['youtube.com', 'YouTube', '#ff4d4d'], ['youtu.be', 'YouTube', '#ff4d4d'],
  ['facebook.com', 'Facebook', '#4d8dff'], ['fb.watch', 'Facebook', '#4d8dff'],
  ['instagram.com', 'Instagram', '#ff5fa2'], ['tiktok.com', 'TikTok', '#4fe3f5'],
  ['twitter.com', 'Twitter / X', '#8b6cff'], ['x.com', 'Twitter / X', '#8b6cff'],
  ['vimeo.com', 'Vimeo', '#ffd43b']
];
async function loadConfig() {
  try {
    config = await api('/api/config', {}, 15000);
    $('keyrow').classList.toggle('hidden', !config.requiresKey);
    const seen = new Set(), box = $('platlist'); box.replaceChildren();
    (config.domains || []).forEach(d => {
      const b = BRANDS.find(x => x[0] === d);
      const label = b ? b[1] : d;
      if (seen.has(label)) return; seen.add(label);
      const s = document.createElement('span'); s.className = 'plat';
      const i = document.createElement('i'); i.style.background = b ? b[2] : '#9aa7c7';
      s.append(i, document.createTextNode(label)); box.append(s);
    });
    if (config.extractorCount > 50) { const m = document.createElement('span'); m.className = 'plat'; const mi = document.createElement('i'); mi.style.background = '#9aa7c7'; m.append(mi, document.createTextNode(`+${config.extractorCount} more sites`)); box.append(m); }
    $('limits').textContent = `Max ${bytes(config.maxFilesizeMB * 1024 * 1024)} · up to ${config.maxDurationMin} min · files are deleted ${config.fileTtlMin} min after they are ready.`;
  } catch (e) { /* config is optional: the page still works */ }
}

/* ---------- URL box helpers ---------- */
function syncClear() { $('clearurl').classList.toggle('hidden', !$('url').value); }
$('url').addEventListener('input', syncClear);
$('url').addEventListener('keydown', e => { if (e.key === 'Enter') $('analyze').click(); });
$('clearurl').onclick = () => { $('url').value = ''; syncClear(); $('url').focus(); };
$('paste').onclick = async () => {
  try {
    const t = await navigator.clipboard.readText();
    if (t) { $('url').value = t.trim(); syncClear(); }
  } catch (e) { status('Clipboard access blocked. Please paste the link manually (long-press → Paste).', 'err'); $('url').focus(); }
};

/* ---------- format / quality selectors ---------- */
function setFormat(v) {
  $('format').value = v;
  document.querySelectorAll('#fmtseg button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  $('qwrap').classList.toggle('hidden', v === 'audio');
}
document.querySelectorAll('#fmtseg button').forEach(b => b.onclick = () => setFormat(b.dataset.v));

function buildQualityChips() {
  const box = $('qchips'); box.replaceChildren();
  [...$('quality').options].forEach(opt => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'q'; b.dataset.v = opt.value; b.disabled = opt.disabled;
    b.textContent = opt.value === 'best' ? 'Best' : opt.value === '2160' ? '4K' : opt.value === '1440' ? '2K' : `${opt.value}p`;
    b.onclick = () => selectQuality(opt.value);
    box.append(b);
  });
  selectQuality('best');
}
function selectQuality(v) {
  $('quality').value = v;
  document.querySelectorAll('#qchips .q').forEach(b => b.classList.toggle('on', b.dataset.v === v));
}

/* ---------- analyze ---------- */
$('analyze').onclick = async () => {
  const url = $('url').value.trim();
  if (!url) { status('আগে একটি ভিডিও URL দিন। (Enter a video link first.)', 'err'); return; }
  if (!/^https:\/\//i.test(url)) { status('Only https:// links are supported.', 'err'); return; }
  stopPoll(); currentJob = null; $('job').classList.add('hidden');
  setLoading($('analyze'), true); $('video').classList.add('hidden');
  status('Analyzing video… (the first request can take up to a minute if the server was asleep)', 'busy');
  try {
    analyzed = await api('/api/analyze', { method: 'POST', body: JSON.stringify({ url }) });
    analyzedUrl = url;
    $('title').textContent = analyzed.title;
    const meta = $('meta'); meta.replaceChildren();
    [[analyzed.extractor, ''], [`${analyzed.formats.length} formats`, 'c']].forEach(([t, c]) => {
      if (!t) return; const s = document.createElement('span'); s.className = 'tag2 ' + c; s.textContent = t; meta.append(s);
    });
    $('dur').textContent = duration(analyzed.duration); $('dur').classList.toggle('hidden', !analyzed.duration);
    $('video').classList.toggle('nothumb', !analyzed.thumbnail);
    if (analyzed.thumbnail) { $('thumb').src = analyzed.thumbnail; $('thumb').parentElement.classList.remove('hidden'); }
    else { $('thumb').removeAttribute('src'); $('thumb').parentElement.classList.add('hidden'); }
    const heights = [...new Set(analyzed.formats.filter(f => f.hasVideo && f.height).map(f => f.height))].sort((a, b) => b - a);
    const select = $('quality');
    for (const opt of [...select.options]) { if (opt.value === 'best') continue; const h = Number(opt.value); opt.disabled = !heights.some(x => x >= h); }
    buildQualityChips(); setFormat('video');
    $('video').classList.remove('hidden');
    status('Video analyzed. Choose a quality and start downloading.', 'ok');
  } catch (e) { analyzed = null; status(`Error: ${e.message}`, 'err'); }
  finally { setLoading($('analyze'), false); }
};

/* ---------- download ---------- */
function startPolling() { stopPoll(); pollFails = 0; pollJob(); poller = setInterval(pollJob, 1500); }
function stopPoll() { if (poller) clearInterval(poller); poller = null; }

$('download').onclick = async () => {
  if (!analyzed) return; setLoading($('download'), true);
  try {
    const job = await api('/api/download', { method: 'POST', body: JSON.stringify({ url: analyzedUrl, title: analyzed.title, quality: $('quality').value, audioOnly: $('format').value === 'audio' }) });
    currentJob = job.id; $('job').classList.remove('hidden'); $('jobtitle').textContent = analyzed.title; $('joberror').textContent = '';
    $('percent').textContent = '0%'; $('bar').style.width = '0%'; $('ring').style.setProperty('--p', 0);
    $('save').classList.add('hidden'); $('retry').classList.add('hidden'); $('cancel').classList.remove('hidden');
    status(job.duplicate ? 'This download is already running.' : 'Download started…', 'busy');
    startPolling();
    $('job').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (e) { status(`Error: ${e.message}`, 'err'); }
  finally { setLoading($('download'), false); }
};

const recorded = new Set();
async function pollJob() {
  if (!currentJob) return;
  const id = currentJob;
  try {
    const j = await api(`/api/jobs/${id}`, {}, 20000);
    if (id !== currentJob) return;
    pollFails = 0;
    const p = Math.max(0, Math.min(100, j.percent || 0));
    $('percent').textContent = `${Math.round(p)}%`; $('bar').style.width = `${p}%`; $('ring').style.setProperty('--p', p);
    const st = $('jobstate'); st.textContent = j.status === 'queued' && j.position ? `Queued · #${j.position}` : j.status; st.className = 'state ' + j.status;
    $('speed').textContent = j.status === 'downloading' ? (j.speed ? `${bytes(j.speed)}/s` : '') + (j.total ? ` · ${bytes(j.downloaded)} / ${bytes(j.total)}` : '') : '';
    $('eta').textContent = j.status === 'downloading' && j.eta ? `ETA ${clock(j.eta)}` : '';
    if (j.status === 'completed') {
      $('save').href = `/api/jobs/${id}/file`; $('save').classList.remove('hidden'); $('cancel').classList.add('hidden');
      $('joberror').textContent = '';
      stopPoll(); record(id, j.title, 'completed');
      status(`Download complete (${bytes(j.size)}). Tap “Save file” within ${Math.max(1, Math.round((j.expiresInSec || 0) / 60))} min.`, 'ok');
    }
    if (['error', 'cancelled'].includes(j.status)) {
      $('joberror').textContent = j.error || (j.status === 'cancelled' ? 'Cancelled.' : 'Download failed.');
      $('retry').classList.remove('hidden'); $('cancel').classList.add('hidden');
      stopPoll(); record(id, j.title, j.status);
      status(j.status === 'cancelled' ? 'Download cancelled.' : 'Download failed.', 'err');
    }
  } catch (e) {
    if (id !== currentJob) return;
    if (/not found|expired|restarted|জবটি/i.test(e.message)) { $('joberror').textContent = e.message; $('cancel').classList.add('hidden'); stopPoll(); status('The job is gone. Please start the download again.', 'err'); return; }
    if (++pollFails >= 6) { $('joberror').textContent = e.message; stopPoll(); status('Lost connection to the server.', 'err'); }
  }
}
$('retry').onclick = async () => {
  if (!currentJob) return;
  try {
    await api(`/api/jobs/${currentJob}/retry`, { method: 'POST' });
    $('retry').classList.add('hidden'); $('cancel').classList.remove('hidden'); $('joberror').textContent = '';
    status('Resuming download…', 'busy');
    startPolling();
  } catch (e) { $('joberror').textContent = e.message; }
};
$('cancel').onclick = async () => {
  if (!currentJob) return;
  try { await api(`/api/jobs/${currentJob}/cancel`, { method: 'POST' }); await pollJob(); }
  catch (e) { $('joberror').textContent = e.message; }
};

/* ---------- history (kept privately in this browser only) ---------- */
const ICONS = {
  completed: '<path d="M5 13l4 4L19 7"/>',
  error: '<path d="M6 6l12 12M18 6L6 18"/>',
  cancelled: '<path d="M6 6l12 12M18 6L6 18"/>',
  other: '<path d="M12 3v12m0 0l-5-5m5 5l5-5M4 20h16"/>'
};
function readHistory() { try { const v = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
function writeHistory(list) { try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 30))); } catch (e) { /* storage unavailable */ } }
function record(id, title, st) {
  const key = id + st;
  if (recorded.has(key)) return; recorded.add(key);
  const list = readHistory().filter(r => r.id !== id);
  list.unshift({ id, title: title || 'Video', status: st, at: Date.now() });
  writeHistory(list); loadHistory();
}
function loadHistory() {
  const box = $('history'); box.replaceChildren();
  const rows = readHistory();
  if (!rows.length) { const d = document.createElement('div'); d.className = 'empty'; d.textContent = 'No download history yet.'; box.append(d); return; }
  rows.slice(0, 10).forEach(r => {
    const div = document.createElement('div'); div.className = 'hist';
    const ic = document.createElement('div'); ic.className = 'hi ' + r.status;
    ic.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${ICONS[r.status] || ICONS.other}</svg>`;
    const t = document.createElement('div'); t.className = 'ht'; t.textContent = r.title || 'Video';
    const s = document.createElement('span'); s.className = 'state ' + r.status; s.textContent = r.status;
    div.append(ic, t, s); box.append(div);
  });
}
$('clear').onclick = () => { writeHistory([]); loadHistory(); };

buildQualityChips();
loadHistory();
loadConfig();

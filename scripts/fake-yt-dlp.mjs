#!/usr/bin/env node
// Test double for yt-dlp. Behaviour is selected by words in the URL. Used ONLY by the test-suite.
import fs from 'node:fs';
const args = process.argv.slice(2);
const url = args[args.length - 1] || '';
if (args.includes('--version')) { console.log('2099.01.01-fake'); process.exit(0); }
if (args.includes('--help')) { console.log('  --js-runtimes RUNTIME'); process.exit(0); }
if (args.includes('--list-extractors')) { console.log(['youtube', 'youtube:tab', 'Facebook', 'Instagram', 'TikTok', 'Twitter', 'Vimeo', 'generic', 'BrokenSite (CURRENTLY BROKEN)'].join('\n')); process.exit(0); }
if (url.includes('fail')) {
  console.error("ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use cookies from /srv/secret/path/cookies.txt");
  process.exit(1);
}
if (args.includes('--dump-single-json')) {
  console.log(JSON.stringify({
    id: 'abc', title: 'Fake Video', duration: url.includes('long') ? 99999 : 42, extractor_key: 'Fake',
    thumbnail: 'https://example.com/t.jpg', subtitles: { en: [{ ext: 'vtt' }] }, webpage_url: url,
    formats: [
      { format_id: '18', ext: 'mp4', height: 360, width: 640, vcodec: 'avc1', acodec: 'mp4a', url: 'https://x/1' },
      { format_id: '22', ext: 'mp4', height: 720, width: 1280, vcodec: 'avc1', acodec: 'mp4a', url: 'https://x/2' }
    ]
  }));
  process.exit(0);
}
const tpl = args[args.indexOf('-o') + 1];
const out = tpl.replace('%(ext)s', args.includes('--write-subs') ? 'en.srt' : args.includes('-x') ? 'mp3' : 'mp4');
const line = (d, t, sp, eta) => console.log(`NYX|${d}|${t}|NA|${sp}|${eta}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
if (url.includes('big')) { line(999999999999, 1000000000000, 1000, 5); await sleep(30000); process.exit(0); }
if (url.includes('slow')) { line(10, 100, 100, 9); await sleep(60000); process.exit(0); }
line(10, 100, 100, 9); await sleep(150);
line(50, 100, 200, 4); await sleep(150);
fs.writeFileSync(out, 'hello-media');
line(100, 100, 200, 0);
process.exit(0);

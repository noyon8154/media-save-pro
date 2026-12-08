# NoyonX Media Save Pro

Web app and API for saving media you own or are authorized to download, powered by [yt-dlp](https://github.com/yt-dlp/yt-dlp) and FFmpeg.
It does **not** bypass DRM, logins, private access restrictions or platform security controls.

📖 Full Bengali guide with Render steps: [README_BN.md](README_BN.md)

## Deploy on Render (Free Web Service, Docker)
1. Render → **New + → Web Service** → pick this repo → Runtime **Docker**, Instance **Free**.
2. Health Check Path: `/api/health`. No environment variables are required (see `.env.example` for optional ones).
3. Do **not** set `PORT`; Render provides it. The server listens on `0.0.0.0:$PORT` and uses `trust proxy = 1`.
4. A `render.yaml` Blueprint is included as an alternative.

The image installs Node.js 22, Python 3, FFmpeg and yt-dlp (rebuild with "Clear build cache & deploy" to update yt-dlp).

**Render Free limitations:** no persistent disk (downloads live in `/tmp` and are deleted on restart/spin-down and after `JOB_TTL_MIN`), 512 MB RAM (keep `MAX_CONCURRENT=1`), cold start of ~1 minute after idling. Several platforms block datacenter IPs or demand login/bot checks; those links will fail and this app will not try to circumvent that.

## Run locally
```bash
npm install            # needs Node 20+, plus yt-dlp and FFmpeg on PATH
cp .env.example .env
npm start              # http://localhost:3000
npm run check && npm test
```

## API
`GET /api/health` · `GET /api/config` · `POST /api/analyze` · `POST /api/download` · `GET /api/jobs/:id` · `POST /api/jobs/:id/cancel` · `POST /api/jobs/:id/retry` · `GET /api/jobs/:id/file`

## Security model
HTTPS-only URLs to any public site yt-dlp supports (`/api/extractors` lists them; optional `RESTRICT_HOSTS`/`BLOCKED_HOSTS`); all yt-dlp/ffmpeg traffic is forced through a built-in egress filter proxy (HTTPS 443, public IPs only, DNS pinned); IP literals, localhost, private/link-local ranges and unsafe redirects are blocked; per-IP rate limits, queue and per-IP job limits; file-size, duration and time limits; temp files auto-deleted; only `index.html`, `style.css`, `app.js` are served; user input never reaches a shell (arguments are passed as an array after `--`); raw yt-dlp errors are never returned to clients.

MIT licensed.


**Limits:** default max file size is 1 GB (`MAX_FILESIZE_MB=1024`). **Updating yt-dlp:** rebuild the image (Render: *Clear build cache & deploy*) or let the built-in updater run (`YTDLP_AUTO_UPDATE_HOURS`, default 24). Playlists stay disabled.

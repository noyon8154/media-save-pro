# NoyonX Media Save Pro - production image for Render (Free Web Service compatible)
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PATH="/opt/venv/bin:${PATH}" \
    YTDLP_PIP=/opt/venv/bin/pip

# Python 3 + FFmpeg + tini (reaps yt-dlp/ffmpeg child processes), then yt-dlp in an isolated venv.
# Rebuild the image (Render: "Clear build cache & deploy") for the newest stable yt-dlp. The app also
# self-updates yt-dlp every YTDLP_AUTO_UPDATE_HOURS (default 24, 0 = off). Pin with --build-arg YTDLP_VERSION=2026.12.06.
ARG YTDLP_VERSION=
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg ca-certificates tini \
 && python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --upgrade pip \
 && /opt/venv/bin/pip install "yt-dlp[default]${YTDLP_VERSION:+==$YTDLP_VERSION}" \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js index.html style.css app.js ./
COPY lib ./lib

# Render Free has no persistent disk: downloads live in /tmp and disappear on restart / spin-down.
ENV HOST=0.0.0.0 \
    DOWNLOAD_DIR=/tmp/noyonx/downloads
RUN mkdir -p /tmp/noyonx && chown -R node:node /app /tmp/noyonx /opt/venv
USER node

EXPOSE 10000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]

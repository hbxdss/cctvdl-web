# syntax=docker/dockerfile:1

# ─────────────────────────────────────────────────────────────────────────────
# Stage 1 — build the browser UI and the headless server bundle
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-bookworm AS build

WORKDIR /build

# Electron's binary is only needed for the desktop build, never here.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    npm_config_audit=false \
    npm_config_fund=false

COPY package.json package-lock.json ./
# --ignore-scripts skips Electron / ffmpeg-static postinstall downloads: the web
# build needs neither binary and runtime uses Debian's ffmpeg.
ARG NPM_REGISTRY=""
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi \
 && npm ci --ignore-scripts --no-audit --no-fund

COPY . .
RUN npm run build:web-all

# ─────────────────────────────────────────────────────────────────────────────
# Stage 2 — runtime: Node + ffmpeg + the built assets, no node_modules needed
# ─────────────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS runtime

LABEL org.opencontainers.image.title="cctvdl-web" \
      org.opencontainers.image.description="央视视频下载器（Web 版）" \
      org.opencontainers.image.source="https://github.com/POI-WX/cctvdl" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    PORT=8080 \
    CCTVDL_CONFIG_DIR=/data \
    CCTVDL_DOWNLOAD_DIR=/downloads \
    CCTVDL_RESOURCE_DIR=/app/resources \
    CCTVDL_WEB_DIR=/app/web \
    CCTVDL_FFMPEG_PATH=/usr/bin/ffmpeg

# ffmpeg comes from Debian: the distro build ships with a working CA store, so
# remote HLS segments over HTTPS can be read directly. ca-certificates is needed
# for CCTV's TLS endpoints, tini reaps the short-lived decrypt/ffmpeg children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg \
      ca-certificates \
      tini \
      curl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=build /build/out/server/server.cjs /app/server/server.cjs
COPY --from=build /build/out/web               /app/web
COPY --from=build /build/resources/decrypt     /app/resources/decrypt

RUN mkdir -p /data /downloads \
 && chown -R node:node /data /downloads /app

# Run unprivileged. The image user is uid/gid 1000; mount host folders owned by
# that id (or set `user:` in compose) so downloads can be written.
USER node

EXPOSE 8080
VOLUME ["/data", "/downloads"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/server/server.cjs"]

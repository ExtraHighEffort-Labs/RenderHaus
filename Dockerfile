# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS builder

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.web.json vite.config.ts ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-dejavu-core curl \
  && rm -rf /var/lib/apt/lists/* \
  && ffmpeg -hide_banner -filters | grep -E "subtitles|drawtext|sidechaincompress|ebur128" >/dev/null

WORKDIR /app
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

RUN mkdir -p /data && chown -R node:node /data /app

USER node
VOLUME ["/data"]

ENV NODE_ENV=production \
    RENDERHAUS_PORT=4310 \
    RENDERHAUS_BIND=0.0.0.0 \
    RENDERHAUS_DATA_DIR=/data

EXPOSE 4310

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4310/api/health >/dev/null || exit 1

CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server/index.js"]

# Employee Agents Open-Source Engine (AGPL-3.0)
FROM node:20-bookworm-slim AS builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
COPY packages/contracts/package.json ./packages/contracts/
COPY apps/engine/package.json ./apps/engine/

RUN npm install

COPY packages/contracts ./packages/contracts
COPY apps/engine ./apps/engine
COPY scripts/build-server.mjs ./scripts/build-server.mjs
COPY scripts/ensure-native-modules.mjs ./scripts/ensure-native-modules.mjs

RUN node scripts/ensure-native-modules.mjs node
RUN npm run build:contracts && npx vite build --config apps/engine/admin-ui/vite.config.ts && EDITION=oss node scripts/build-server.mjs --outfile=apps/engine/dist/engine.mjs
RUN npm prune --production

# ----------------------------------------------------
# Minimal Production Runtime
# ----------------------------------------------------
FROM node:20-bookworm-slim AS runner

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    dumb-init \
    chromium \
    fonts-liberation \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV PORT=4100
ENV HOST=0.0.0.0
ENV EMPLOYEE_AGENTS_DATA_DIR=/app/.data
ENV CHROME_BIN=/usr/bin/chromium
ENV XDG_CONFIG_HOME=/tmp/.chromium
ENV XDG_CACHE_HOME=/tmp/.chromium
ENV ENABLE_HEADLESS_BROWSER=1

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/engine/dist ./apps/engine/dist

RUN mkdir -p /app/.data

VOLUME ["/app/.data"]

EXPOSE 4100

HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4100) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "apps/engine/dist/engine.mjs"]

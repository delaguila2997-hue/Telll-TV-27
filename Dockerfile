# syntax=docker/dockerfile:1
# Tell TV production image for Google Cloud Run
# NOTE: Currently single-instance architecture due to SQLite WAL local persistence.
# Deploy with --min-instances=1 --max-instances=1 and a persistent volume or migrate state before scaling out.

FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install --no-save --no-audit --no-fund tsx@4.21.0 && npm cache clean --force

# Copy runtime server sources, shared modules, compiled SPA, and Firebase web config
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/server-db.ts ./server-db.ts
COPY --from=builder /app/server-hls.ts ./server-hls.ts
COPY --from=builder /app/server-p2p.ts ./server-p2p.ts
COPY --from=builder /app/server-payments.ts ./server-payments.ts
COPY --from=builder /app/server-storage.ts ./server-storage.ts
COPY --from=builder /app/src/shared ./src/shared
COPY --from=builder /app/firebase-applet-config.json ./firebase-applet-config.json

# Ensure local temp/data directory exists and is writable by non-root user
RUN mkdir -p /app/.telltv-server/uploads && chown -R node:node /app/.telltv-server

USER node
EXPOSE 8080

# Use tsx so TypeScript parameter properties in server modules run cleanly on Node 22
CMD ["npx", "--no-install", "tsx", "server.ts"]

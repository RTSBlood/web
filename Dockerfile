# syntax=docker/dockerfile:1

# 1. Compilation de l'interface web
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/extension/package.json apps/extension/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web
RUN npm run build -w @disbox/web

# 2. Dépendances de production du serveur uniquement (aucune dépendance native)
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/extension/package.json apps/extension/
RUN npm ci --omit=dev --workspace=@disbox/server --no-audit --no-fund

# 3. Image finale : Node.js exécute directement le TypeScript du serveur
FROM node:24-alpine
# Disbox 3 chiffre ses clés avec ML-KEM-768 (OpenSSL ≥ 3.5) : une image de base trop ancienne doit
# échouer ici, à la construction, et non au démarrage sur les données de l'utilisateur.
RUN node -e "require('node:crypto').generateKeyPairSync('ml-kem-768'); require('node:crypto').argon2Sync('argon2id', { message: 'x', nonce: Buffer.alloc(16), memory: 1024, passes: 1, parallelism: 1, tagLength: 32 })"
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DISBOX_DATA_DIR=/data \
    DISBOX_WEB_DIR=/app/apps/web/dist
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/shared/src packages/shared/src
COPY apps/server/package.json apps/server/
COPY apps/server/src apps/server/src
COPY --from=build /app/apps/web/dist apps/web/dist
# Seul /data est inscriptible (conteneur en lecture seule) : base, copies d'avant migration (backups/),
# fichiers temporaires des sauvegardes (tmp/), clé maîtresse générée en l'absence de DISBOX_MASTER_KEY.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/api/health > /dev/null || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "apps/server/src/index.ts"]

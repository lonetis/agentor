FROM node:26-alpine AS builder

WORKDIR /app
COPY package.json package-lock.json* ./
# No dependency needs its install script: native code ships prebuilt
# (better-sqlite3 13 bundles N-API prebuilds incl. linuxmusl-x64/-arm64,
# rolldown/esbuild/@parcel/watcher come as per-platform optionalDependencies),
# and `nuxt build` runs `nuxt prepare` itself. Skipping scripts matters for
# better-sqlite3: the lockfile does not record its `gypfile: false`, so
# `npm ci` would run an implicit `node-gyp rebuild`, which needs
# python3/make/g++.
RUN npm ci --ignore-scripts
COPY . .
# The build traces every better-sqlite3 prebuild (~20 MB); this image only
# ever runs on Alpine (musl), so keep just those.
RUN npx nuxt build \
    && find .output/server/node_modules/better-sqlite3/prebuilds -type f ! -name 'linuxmusl-*' -delete

FROM node:26-alpine

WORKDIR /app
COPY --from=builder /app/.output/ .output/

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1

CMD ["node", ".output/server/index.mjs"]

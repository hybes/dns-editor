# syntax=docker/dockerfile:1
# Reproducible build for the Nuxt 4 app. Avoids Nixpacks' runtime fetch of nixpkgs
# from GitHub (the source of the 504 build failure) and runs the correct Nuxt 4
# production server (node .output/server/index.mjs, not the legacy `nuxt start`).

# ---- Build stage ----
FROM node:24.22.1-slim AS build
WORKDIR /app

# Keep dependency install scripts in the cached layer. Only the app's
# postinstall needs nuxt.config and the source tree.
COPY package.json package-lock.json ./
RUN npm pkg delete scripts.postinstall && npm ci

# Restore the original package.json before running its postinstall.
COPY . .
RUN npm run postinstall

ARG SENTRY_AUTH_TOKEN
RUN npm run build

# ---- Runtime stage ----
# Only the self-contained .output bundle is needed at runtime — no node_modules.
FROM node:24.22.1-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    NITRO_PORT=3000

COPY --from=build /app/.output ./.output

# Accounts, sessions and encrypted Cloudflare tokens live in a SQLite database here. Mount a
# volume on it (docker run -v dns-manager-data:/app/.data) so they survive a new container.
RUN mkdir -p /app/.data && chown node:node /app/.data
VOLUME /app/.data

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
USER node
# OPENAI_API_KEY (and any other secrets) are injected at runtime by the platform —
# they are read via runtimeConfig and are intentionally NOT baked into the image.
CMD ["node", ".output/server/index.mjs"]

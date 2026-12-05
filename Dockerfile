# One image for every Node process in ParikshaHub: each service API, each worker, the simulators, the scenario
# runner and the tests. docker-compose.yml starts it many times with a different command.
# Why one image: it is built once (faster builds, less disk on an 8 GB laptop and a small server), and every
# process runs exactly the same compiled code, so "worked in one service, not in another" cannot come from a build.

# ---- Stage 1: build -------------------------------------------------------------------------------------------
FROM node:26-slim AS build
WORKDIR /app

# Install every dependency (including dev tools such as the TypeScript compiler) exactly as package-lock.json
# pins them. Plain RUN, no BuildKit-only options, so the image builds on any Docker a reviewer has.
COPY . .
RUN npm ci --no-audit --no-fund

# Compile all TypeScript into JavaScript (each package's dist/ folder), and build the web app (Vite) into
# apps/web/dist, before the build tools are pruned away.
RUN npm run build && npm run build --workspace @ph/web

# Drop dev-only packages so the final image carries only what runs in production.
RUN npm prune --omit=dev

# ---- Stage 2: run ---------------------------------------------------------------------------------------------
FROM node:26-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Only the built result crosses over; the compiler and the npm cache stay behind in stage 1.
COPY --from=build --chown=node:node /app /app

# Never run as root inside the container.
USER node

# docker-compose.yml replaces this with the process to run, e.g. node services/registration/dist/main.js
CMD ["node", "--version"]

# ---- Stage for tests: keeps the dev tools, used by `docker compose run --rm tests` -------------------------------
FROM build AS test
RUN npm ci --no-audit --no-fund
CMD ["npx", "vitest", "run"]

# ---- Stage for the public entry point: Caddy with the web app built in ----------------------------------------
FROM caddy:2.11.9-alpine AS edge
COPY infra/caddy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv

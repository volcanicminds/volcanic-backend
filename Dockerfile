# Stage 1: Dependencies (with fallback toolchain for the data-layer native modules)
FROM node:26-bookworm-slim AS deps

WORKDIR /usr/src/app

# On bookworm/glibc bcrypt has prebuilts: these are only a build fallback.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./

# ALL dependencies, devDeps included (data layer drizzle-orm/pg/bcrypt + tsx for hot-reload), at the
# versions of the lockfile
RUN npm ci --no-audit

# Stage 2: Dev runner (hot-reload via `tsx watch`; the source comes from the -v volume)
FROM node:26-bookworm-slim AS dev-runner

LABEL description="Volcanic Backend (dev)"
LABEL maintainer="Developers <developers@volcanicminds.com>"

WORKDIR /usr/src/app
RUN chown node:node /usr/src/app

# Reuse node_modules (with bcrypt already resolved) without dragging in the compilers
COPY --from=deps --chown=node:node /usr/src/app/node_modules ./node_modules
COPY --chown=node:node . .

USER node
EXPOSE 2230

# What `npm run dev` runs, without npm in between: the signals of `docker stop` reach the process.
# No .env is in the image: mount the source, or pass the variables at runtime.
CMD ["node", "node_modules/tsx/dist/cli.mjs", "watch", "--env-file-if-exists=.env", "server.ts"]

# Docker

> Images based on **node:26-bookworm-slim** (Node ≥ 26, see `.nvmrc`). glibc is preferred over musl
> because `bcrypt` runs on the libuv threadpool, where the musl allocator causes contention under load;
> bookworm ships native prebuilts and gives more predictable runtime performance. The production image
> includes the **data layer** (`@volcanicminds/backend/db`): its libraries (`drizzle-orm`, `pg`,
> `bcrypt`, `openid-client`) are optional peers of the framework, and `Dockerfile.prod` keeps them at
> the versions of the lockfile. A reachable Postgres is required to use it.

## PostgreSQL

```zsh
docker pull postgres:18

# without data mount
docker run -itd -e POSTGRES_USER=vminds -e POSTGRES_PASSWORD=vminds -p 5432:5432 --name vminds-database postgres:18

# with data mount
docker run -itd \
  --name vminds-database \
  -e POSTGRES_USER=vminds \
  -e POSTGRES_PASSWORD=vminds \
  -p 5432:5432 \
  -v ${PWD}/data:/var/lib/postgresql \
  postgres:18
```

Variables read by the data layer (see `docs/CONFIGURATION_V5.md`): `DB_HOST`, `DB_PORT`, `DB_USERNAME`,
`DB_PASSWORD`, `DB_NAME` (default `vminds`).

## pgAdmin (PostgreSQL GUI client)

```zsh
docker pull dpage/pgadmin4:latest

docker run --name vminds-pgadmin -p 5051:80 \
  -e "PGADMIN_DEFAULT_EMAIL=developers@volcanicminds.com" \
  -e "PGADMIN_DEFAULT_PASSWORD=vminds" \
  -d dpage/pgadmin4

# Postgres container IP to connect pgAdmin
docker inspect $(docker ps -aqf "name=vminds-database") | grep -E '^\s+"IPAddress":' | awk -F'"' '{print $4}' | head -1
```

pgAdmin at `http://127.0.0.1:5051` (log in with the credentials above; add a server using the Postgres container IP).

## Build & run the backend

```zsh
# dev (hot-reload via tsx watch; mounts the source as a volume)
docker build -f Dockerfile -t volcanic-backend:dev .
docker run --rm -p 2230:2230 \
  -v ${PWD}:/usr/src/app -v /usr/src/app/node_modules \
  --env-file .env -it volcanic-backend:dev

# prod (multi-stage: tsc build + slim runtime)
docker build -f Dockerfile.prod -t volcanic-backend-prod .
docker run -dp 2230:2230 --env-file .env -it volcanic-backend-prod

# detached with autoremove on stop
docker run --rm -dp 2230:2230 --env-file .env -it volcanic-backend-prod

# remove
docker image rm volcanic-backend-prod

# prune everything
docker system prune --all
```

What the two images hold true:

- **No secret and no data inside.** `.dockerignore` keeps every `.env` file, `data`, `logs` and
  `*.log` out of the build context: the variables arrive at runtime, with `--env-file` or from the
  orchestrator.
- **An unprivileged process.** Both run as the user `node` (uid 1000). In the production image it can
  write only `/usr/src/app/dist/data`, where the packages of the exports land by default. To keep
  them, mount a volume there, or set `EXPORT_DIRECTORY` to a mounted folder uid 1000 can write.
- **Signals arrive.** `node` is the process of the container, with no `npm` before it, so
  `docker stop` starts the graceful shutdown. Give it more time than the shutdown takes:
  `docker stop --time 35`.
- **No PostgreSQL client.** `pg_dump` and `psql` are not in the image: the export, the destruction
  and the import of a tenant answer `EXPORT_TOOL_MISSING` until a derived image installs a
  `postgresql-client` at least as recent as the server.

> **Network:** to let the backend reach Postgres, use a shared docker network
> (`docker network create vminds` and `--network vminds` on both containers) and set
> `DB_HOST=vminds-database`. Alternatively `--network=host` on Linux, or `host.docker.internal`
> on Docker Desktop (Mac/Windows).

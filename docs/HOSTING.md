# Host a Switchman collector

Use one Compose project per tenant on one host with a persistent local disk. Each project has its own SQLite volume. Run one collector replica per volume. The included example binds to loopback. Put a TLS reverse proxy in front of it and restrict admin access. Set the public URL to the HTTPS origin browsers reach, without a trailing slash.

## Build and test locally

From the repo root with Node 24, pnpm and Docker Compose installed, run

```sh
pnpm install --frozen-lockfile
pnpm --filter @switchman/runtime build
node examples/hosted/build.mjs
node examples/hosted/smoke.mjs
```

The test creates a disposable project with random keys and an ephemeral port. It checks site isolation and verifies a recorded exposure after replacing the container. It removes only that test project and volume. The image contains bundled code. Docker receives only the build output.

## Start a tenant

From `examples/hosted`, copy `.env.example` to `.env` with mode 600. Set a unique `SWITCHMAN_ADMIN_KEY` generated with `openssl rand -hex 32`, plus `SWITCHMAN_PUBLIC_URL`. Add a different `SWITCHMAN_SITE_KEY__demo` for a site named exactly `demo`. Site keys grant write access for that site. Keep the global key with the operator. Use separate site and webhook secrets. Use a separate private environment file and loopback port for each tenant.

```sh
docker compose -p tenant1 up --build -d --wait
curl -fsS http://127.0.0.1:8787/ready
```

Set `SWITCHMAN_PORT` to change the host port. For a separate tenant file set `SWITCHMAN_ENV_FILE` to its absolute path and pass the same path with Compose's `--env-file` option. Use a clean shell so inherited values cannot override secrets. To rotate a key, replace the value, recreate the collector with `docker compose -p tenant1 up -d --force-recreate --wait` and update callers. Verify the old key returns 401. Avoid logging authorization headers and dashboard URLs with query keys.

Readiness checks the sites table after migration. Monitor disk space and training errors separately. Training defaults to hourly. See [storage](STORAGE.md) for retention and cache behavior.

## Backup and recover

Take snapshots before upgrades and on a regular schedule. SQLite's backup API includes committed WAL changes. Copy the snapshot to encrypted storage off the host.

```sh
umask 077
docker compose -p tenant1 exec -T collector node -e "const { DatabaseSync, backup } = require('node:sqlite'); backup(new DatabaseSync(process.env.SWITCHMAN_DB), '/data/snapshot.db')"
docker compose -p tenant1 cp collector:/data/snapshot.db ./snapshot.db
sqlite3 snapshot.db 'PRAGMA integrity_check'
```

Expect `ok`. Keep snapshots outside the checkout and remove the staging copy after transfer. Never copy a live database file alone. Keep the original volume intact during recovery. Start a new project with a fresh volume and a different port. From the same directory run

```sh
export SWITCHMAN_PORT=8788
docker compose -p recovery build
docker compose -p recovery run --rm -T --no-deps collector sh -c 'set -C; cat > /data/switchman.db' < snapshot.db
docker compose -p recovery up -d --wait
curl -fsS http://127.0.0.1:8788/ready
```

Check the expected site report and policy version with a scoped key before switching the proxy. Stop the old collector to avoid duplicate scheduled work. Keep the old volume until the recovery is verified. Rebuild the runtime and hosted bundle before each image upgrade.

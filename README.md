# Fieldstack

> Personal modular productivity framework

[![한국어](https://img.shields.io/badge/README-한국어-blue)](README_ko.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![GitHub Org](https://img.shields.io/badge/GitHub-fieldstack--project-181717?logo=github)](https://github.com/fieldstack-project)

---

## About

Fieldstack is an open-source, self-hosted modular framework for personal productivity and finance management.

**Developed and maintained by** [PSquare DIVISION](https://github.com/psquare-division)

### Core Values
- ✅ **Completely Free** - No feature restrictions
- ✅ **Self-hosted** - Your data, your control
- ✅ **Modular** - Install only what you need
- ✅ **Open Source** - MIT License
- ✅ **Community-driven** - Built together

---

## Development Status

Fieldstack is being **refactored** so that a single person can install it on their own server and use it every day, with data and attachments preserved across updates and server moves.

- Working in code today: core auth (email/password, TOTP 2FA, passkeys, single sign-on, invite links, admin PIN), setup
  wizard, module system, Docker and Linux installs, file storage (local, NAS, S3-compatible), backup and restore, in-app notifications, and the
  **Ledger**, **Subscription** and **Media log** modules.
- Progress (steps, order, done-criteria) is not tracked in this README. It lives in a single plan document kept
  outside this repo (`Current_Plan.md` in the maintainer's documentation vault).

---

## Tech Stack

| Layer | Technology |
| ----- | ---------- |
| Frontend | React 19, Vite, TypeScript (strict) |
| Backend | Node.js, Express 5, tsx |
| Database | PostgreSQL 16 (primary) · SQLite via `better-sqlite3` |
| Auth | JWT, TOTP 2FA, passkeys (WebAuthn), single sign-on (OpenID Connect), bcrypt (`bcryptjs`) for passwords and the admin PIN |
| i18n | i18next · react-i18next (ko / en) |
| Scheduler | node-cron (Core Scheduler with DB logging) |
| Exchange rates | Frankfurter API (DB-cached) |
| Monorepo | pnpm workspaces |
| Testing | Vitest |
| UI Components | `@fieldstack/controls` (internal), Storybook |
| Styling | CSS custom properties (design token system) + per-view CSS, no Tailwind |
| Tunneling | Cloudflare Tunnel (Quick / Named) |

---

## Getting Started

### Hardware

| | Minimum | Recommended |
| --- | --- | --- |
| CPU | 1 core (x86-64) | 2 cores |
| Memory | 1 GB | 2 GB |
| Free disk | 5 GB | 10 GB, plus your attachments and backups |

The server needs little; the headroom is for the operating system, Docker and building on the same machine. Measured on
2026-12-29 (Docker Desktop, PostgreSQL 16, almost empty data, one user clicking through the screens for a minute):

| | App (SQLite) | App (PostgreSQL) | PostgreSQL container |
| --- | --- | --- | --- |
| Memory, idle after install (average) | 38 MB | 40 MB | 36 MB |
| Memory, light use (average / highest) | 48 / 51 MB | 54 / 70 MB | 62 / 66 MB |
| CPU, idle / light use (average, 100% = one core) | 0.4% / 3.0% | 0.5% / 3.8% | 1.3% / 3.1% |

- Memory is what `docker stats` shows (without file cache). The app process itself (RSS) is about 95 MB. CPU was measured on a desktop PC; slower CPUs show higher percentages.
- The same use also worked with the app limited to 256 MB and half a core, and PostgreSQL to 128 MB and half a core.
- Building (install + build) worked in a container limited to 768 MB without swap, and took about 4 minutes with 2 cores.
- Disk: app image 413 MB, PostgreSQL image 395 MB, a new PostgreSQL database 49 MB; the rest is build cache.
- The two columns in the first table are our judgement from these numbers. A real 1 GB machine, arm64 (Raspberry Pi), large data
  and many users at once were not measured.

### Install with Docker

The host only needs Docker with Compose v2 — no Node.js or pnpm. Two examples are included. PostgreSQL is the
default; SQLite is the lighter option that is quicker to set up (one container, one file).

| | `compose.postgres.yml` (default) | `compose.sqlite.yml` (light, simple setup) |
| --- | --- | --- |
| Containers | app + PostgreSQL | app only |
| Database | separate volume; the DB port is not published | one file in the data volume (`/data/db/fieldstack.db`) |
| Volumes (keep these) | `fieldstack-pg_app-data`, `fieldstack-pg_db-data` | `fieldstack-sqlite_data` |

```bash
git clone https://github.com/fieldstack-project/fieldstack.git
cd fieldstack
cp .env.example .env
# PostgreSQL example only: put a new random value into POSTGRES_PASSWORD (the SQLite example needs nothing)
openssl rand -hex 32
# (no openssl? docker run --rm node:22-bookworm-slim node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")

docker compose -f compose.postgres.yml up -d --build    # or the lighter SQLite example: -f compose.sqlite.yml
docker compose -f compose.postgres.yml logs app          # shows the setup code
```

Open `http://127.0.0.1:3000`, enter the setup code, press "connection test" (the database is already chosen by the
Compose file), create the admin, and install. After installing, you land on the main screen, already signed in as the admin you just created.

- By default the port is published on `127.0.0.1` only. For other devices use Tailscale Serve on the same host
  (`tailscale serve --bg 3000`, and set `TRUST_PROXY=on` — see below). For direct LAN access, swap the
  `ports` line as the comment in the Compose file shows.
- Update, going back and restoring: see [Update and restore with Docker](#update-and-restore-with-docker). Data stays in the volumes.
  **Do not use `down -v`** (it deletes the volumes) and do not change `name:` in the Compose file.
- Back up the volumes **and** `.env` (the DB password is only there). App backups go to
  `/data/backups/app` inside the data volume by default; make one with Admin → Backup or
  `docker compose -f <file> exec app node dist/cli/fieldstack.js backup`, and copy them off the host
  (`docker compose cp app:/data/backups/app ./backups`), or mount another disk and set `FIELDSTACK_BACKUP_DIR`.
- The container health check uses `/health/ready`; it reports unhealthy until installation is finished.
- Inside the container the install wizard does not start databases itself (`FIELDSTACK_DB_AUTO_SETUP=off`).
- PostgreSQL: version 16 is the supported and tested version (the Compose example, CI and the development DB all
  use `postgres:16-alpine`). Other versions are untested.
- SQLite notes: run one app container per data volume, keep the volume on a local disk (not a network share), and
  there is no tool yet to move data between SQLite and PostgreSQL.
- Cloudflare Tunnel: the image has no `cloudflared` binary, so starting a tunnel from Admin → Reverse proxy fails for now.

#### Update and restore with Docker

```bash
F=compose.postgres.yml                                   # or compose.sqlite.yml
# Update: back up, keep the current image, rebuild
docker compose -f $F exec app node dist/cli/fieldstack.js backup
docker tag fieldstack:local fieldstack:before-update
git pull && docker compose -f $F up -d --build

# Restore a backup into this install (the current state is backed up first)
docker compose -f $F exec app node dist/cli/fieldstack.js backup --list
docker compose -f $F stop app
docker compose -f $F run --rm app node dist/cli/fieldstack.js restore /data/backups/app/<file> --dry-run
docker compose -f $F run --rm app node dist/cli/fieldstack.js restore /data/backups/app/<file> --yes
docker compose -f $F up -d
```

- **Going back to the previous version:** stop the app, restore the backup made before the update as above, then start the old
  image with `FIELDSTACK_IMAGE=fieldstack:before-update docker compose -f $F up -d --no-build`. Use the old image for the
  `restore` commands too (same `FIELDSTACK_IMAGE=…` in front). Without the restore, the old program would run on a database
  the new version already changed.
- **New machine:** set up `.env`, do not run the setup wizard, and restore from a mounted folder before the first start:
  `docker compose -f $F run --rm -v "$PWD/backups:/restore:ro" app node dist/cli/fieldstack.js restore /restore/<file> --dry-run`,
  then the same with `--yes`, then `up -d`.

### Install on Linux (Ubuntu/Debian, systemd)

Installs directly on a server without Docker. It runs as a dedicated `fieldstack` user, starts at boot and logs to
journald. By default it only listens on the server itself (`127.0.0.1:3000`). Details (PostgreSQL, update and
rollback, restore, uninstall) are in [`deploy/linux/README.md`](deploy/linux/README.md) (Korean).

```bash
# Needs Node.js 22+ (Ubuntu's own nodejs is 18 — use NodeSource 22.x or the official tarball), git, build-essential, python3
sudo corepack enable                               # pnpm
git clone https://github.com/fieldstack-project/fieldstack.git && cd fieldstack
./deploy/linux/build-release.sh                    # → releases/fieldstack-<id>.tar.gz (as a normal user)
sudo ./deploy/linux/install.sh install releases/fieldstack-<id>.tar.gz
sudo journalctl -u fieldstack | grep '설치 코드' | tail -n 1   # the setup code (log line is in Korean)
```

| Path | Contents |
| --- | --- |
| `/opt/fieldstack/releases/<id>`, `current` | program (owned by root, read-only) |
| `/var/lib/fieldstack` | data (`FIELDSTACK_DATA_DIR`) |
| `/etc/fieldstack/fieldstack.env` | settings and secrets (DB URL) — back up together with the data |
| `/var/backups/fieldstack` | data folder backup taken right before each update or rollback |

- Update: `git pull` → `build-release.sh` → `install.sh install <new bundle>` (stop → back up the data folder →
  switch → start and check). Roll back: `sudo ./deploy/linux/install.sh rollback`. That update backup does not include
  a PostgreSQL database — make an app backup first (Admin → Backup, or `sudo fieldstack backup`), which does.
- Status and logs: `systemctl status fieldstack`, `journalctl -u fieldstack -f`.
- Tested with SQLite and Node 22.24.0 (NodeSource package) on Ubuntu 24.04 and Debian 12 in systemd containers, and with SQLite and
  PostgreSQL 16.16 on Ubuntu 24.04 (WSL2). Real servers and VMs, a real power cycle, Debian 13 and arm64 are untested.

### Install on Proxmox VE (VM or unprivileged LXC) — untested on real Proxmox

> ⚠ The guide and helper have **not been run on a real Proxmox VE host**. Command names were checked against the
> Proxmox VE 9.3.1 docs and the helper was tested with fake commands only. See [`deploy/proxmox/README.md`](deploy/proxmox/README.md) (Korean)
> for what was and was not checked.

- **Unprivileged LXC** (lightest): install inside the container with the Linux installer above (systemd). Needs
  `features: nesting=1`; a systemd drop-in is provided in case the service's sandboxing is blocked.
- **VM**: inside the VM, use either the Linux installer or Docker Compose.
- `deploy/proxmox/fieldstack-pve.sh lxc|vm` runs on the Proxmox host and only creates the guest. It shows a preview by
  default and changes nothing without `--yes`; it stops if the guest ID, a disk for that ID, or a non-empty data
  folder already exists.
- Fieldstack still listens only on `127.0.0.1` inside the guest. Put Tailscale in the same guest (`tailscale serve --bg 3000`).
- Back up `/var/lib/fieldstack`, `/etc/fieldstack/fieldstack.env` (and `pg_dump` for PostgreSQL). Proxmox backups (vzdump)
  include them only when they are on the guest's own disk — bind mounts are never included.

### Deploy on Railway — not tested on a real Railway deployment

> ⚠ Never deployed to a real Railway project. Checked against the Railway docs (2026-12-23) and simulated locally with
> Docker only. Steps and unverified items: [`deploy/railway/README.md`](deploy/railway/README.md) (Korean).

- Build from the root `Dockerfile`, leave the start command empty, and let Railway set `PORT` (the app and health check follow it).
- Health check path `/health` (`/health/ready` returns 503 before setup, so the first deploy would fail).
- One volume on the app service mounted at `/data`, plus `RAILWAY_RUN_UID=0` (Railway volumes are root-owned),
  and `DB_PROVIDER=sqlite` or Railway PostgreSQL (`DATABASE_URL=${{Postgres.DATABASE_URL}}`). One instance only.
- Do the first setup without a public domain, through a `railway ssh` port forward and the setup code. Keep `TRUST_PROXY` off.
- Redeploying without the volume loses the install state, settings, SQLite data and receipts.

### Local Development

```bash
# Requires Node.js 22+ and pnpm 11 (pinned in package.json — `corepack enable` picks it up)
git clone https://github.com/fieldstack-project/fieldstack.git
cd fieldstack
pnpm install

# Start a development PostgreSQL (Docker required, 127.0.0.1:5432 only — not for production)
docker compose up -d

# Run dev server (web + api in parallel)
pnpm dev              # web + api (includes install wizard) — Linux, macOS, WSL
# On Windows `pnpm dev` starts only the web server: run `pnpm dev:api` and `pnpm dev:web` in two terminals
# → Web:  http://127.0.0.1:5173
# → API:  http://127.0.0.1:3000

# Storybook (UI components)
pnpm storybook        # http://localhost:6007

# Build & checks (same commands as CI)
pnpm build            # core → controls → web → api (+ modules) → copy web into apps/api/public
pnpm typecheck        # run after build (packages are resolved from their dist/)
pnpm test
```

There are no built-in dev accounts. Create the first admin account in the install wizard.

### Versions and channels

Fieldstack follows [SemVer](https://semver.org) (`MAJOR.MINOR.PATCH`), starting at `0.1.0`. `1.0.0` is the first official public release.

| Channel | Looks like | Docker tag (planned, no images are published yet) |
| --- | --- | --- |
| Stable | `0.3.0` | `0.3.0`, `stable` (= `latest`) |
| Beta | `0.3.0-beta.1` | `0.3.0-beta.1`, `beta` |
| Alpha | `0.3.0-alpha.1` | `0.3.0-alpha.1`, `alpha` |

- Order: `alpha` < `beta` < `rc` < no suffix. When a beta is done, only the suffix is dropped. `0.3.0-rc.1` is an optional last check before a release.
- The version lives in the root `package.json`. Change it with `pnpm version:set 0.2.0`, which copies it to every package (never edit them by hand; `pnpm test` fails if they differ).
- Built-in modules have their own version in `module.json`, raised only when that module changes.
- See the running version in Admin → **Status**, the first server log line, `GET /health`, or `pnpm fieldstack --version`. Backups record it too.
- Module authors: a range such as `>=0.3.0` does not include betas. To support them write `>=0.3.0-beta.1`, which covers betas of `0.3.0` only — add `|| >=0.4.0-beta.1` for the next ones. (Fieldstack does not read `engines.fieldstack` yet.)

### Installing (first run)

- On startup the console (log) shows a **setup code** in the install banner. Enter it on the first wizard step;
  only someone who can see the server console can create the first admin. If the console is hard to reach,
  preset it with `FIELDSTACK_SETUP_CODE` (8+ characters).
- Steps: connect DB → check for existing data → schema → admin → save settings → save install state → start app.
  If it stops halfway, retry from the same screen (finished steps are skipped or safely redone).
- When it finishes, the main screen opens on the same address **without restarting the server**, already signed in as the
  admin you just created. Only the browser that ran the installation gets that session. If the page was reloaded or the
  connection dropped midway, sign in normally.
- Sign-in keys (JWT) are created on the first start and kept in `<data folder>/jwt.key`; you don't need to set them.
- If `installed.lock` is missing but old data exists (install record in the settings file, a database with accounts,
  files in the old locations), the wizard does not create a new admin and shows recovery steps instead. If an installed
  server cannot reach its database, it shows a database error (not the wizard) and continues once the database is back.
- SQLite: if `installed.lock` exists but the database file is missing (or is an empty DB with no accounts), the server
  does not start on an empty DB; it shows `SQLITE_DATA_MISSING` (new admin registration stays blocked). Restore the file
  from a backup and it continues to the login screen without a restart.
- Status: `GET /health` (always 200 while running; `status` is `ok`/`degraded`, details in `mode`, `installed`, `ready`,
  `db`), `GET /health/ready` (200 only when logged-in use works and the DB is fine, otherwise 503), `GET /setup/status`
  (used by the web app to pick a screen).

### Admin PIN, sign-in limits, resets

- **Admin PIN**: 4–6 digits (longer is safer); a new PIN can’t be all one digit (1111) or a straight run up or down (1234, 98765 — 9→0 wrap-around like 9012 is allowed). You choose it in the setup wizard and can change it in Admin → Security.
  A PIN you already set keeps working (stored as a bcrypt hash; PINs of up to 12 digits accepted by the old wizard still verify).
- **Attempt limits** (login, TOTP code, admin PIN — including `/auth/pin/verify` and `/auth/password/recovery/issue`):
  5 wrong tries in a row from the same IP or for the same target (account / admin PIN) lock it for 1 minute. Each further
  wrong try before a success locks it longer: 5 minutes → 15 minutes → 1 hour. A correct try resets the count; 24 hours
  with no failures also resets it. While locked even the right value is refused (HTTP 429 with only the remaining wait
  time). Locks are stored in the database, so restarting the server does not clear them. Failures are logged without the
  PIN or password.
- **Module management**: reloading or installing modules (`/core/modules/reload`, `/core/modules/:name/install`) is
  admin-only. Turning a module on/off for yourself only needs a login.
- **Factory reset** deletes every table in the database that Fieldstack made — accounts, settings and module data
  (ledger, subscriptions, …) — and returns to the setup wizard. Files in the data folder (uploaded receipts, …) are kept.
  **Partial reset** only empties shared links and their access log.

### Sign-in methods and new accounts

All of these are set in Admin → Security and are off by default, except password sign-in.

- **Passkeys**: sign in without an email. They work only on `https://` or `localhost` (use Tailscale Serve or another HTTPS proxy).
- **Single sign-on (OpenID Connect)**: tested with test providers only, not with real Google, Authentik or Keycloak.
- **New accounts**: open registration on/off, or invite links made by an admin (always normal users).
- **Two-factor requirement**: TOTP or a passkey. The last working sign-in method of the admins cannot be turned off.
- The admin PIN is asked only for sensitive actions (restore, factory reset, security settings, …) and stays valid for 5 minutes.

### Admin status screen

Admin → **Status** (admin only) shows on one page: version, run mode, running user (root or not), listen address and
port, container or direct run, trust-proxy setting, data folder (writable or not, disk space, size), database (type,
connection, migrations per module), recent backups (last success and failure, schedule, retention, folder), modules
(on / off / failed with the reason), tunnel and sharing state, and where each setting came from. Secrets (DB password,
JWT keys, API keys, tunnel token, setup code) are never shown — only "set" / "not set".

- **External APIs**: each external API the server calls (Frankfurter exchange rates and Wikidata without a key; TMDB and
  MyAnimeList only after you enter a key) has a request count, an optional daily/monthly limit and a pause switch
  (change them in Admin → **External APIs**). Over the limit only that integration stops
  (HTTP 429); cached values keep working. API keys, for integrations that need one, are stored encrypted and never
  shown again (only the last few characters). The encryption key is `ENCRYPTION_KEY` or, if unset,
  `<data folder>/secret.key` — back it up with the data folder; without it saved keys can't be read and must be entered
  again. Refreshing exchange rates by hand (`/core/exchange-rates/refresh`) is admin-only.
- If the database is down the admin page can't check your login and shows the public `/health` state instead.

### File storage (local, NAS, S3-compatible)

Admin → **Storage** (admin only) decides where attachments such as ledger receipts go.

- Kinds: **local** (`<data folder>/uploads`, the default, can't be removed), **NAS** (a folder the OS has already
  mounted — SMB/NFS; Fieldstack never creates it and leaves a marker file `.fieldstack-storage.json` there on the
  first test, so it won't write into an empty folder left by a dropped mount) and **S3-compatible** (endpoint, bucket,
  region, path-style, optional prefix — MinIO, RustFS, R2, B2 and the like). Only S3 servers you add are contacted.
- One default plus overrides per module or file kind (e.g. `ledger:receipt`); the narrowest rule wins and applies to
  new files only. Each file remembers which storage it is on, so files saved before a change still open from where
  they are. Receipts saved by older versions count as local.
- If a storage can't be reached, only work that needs it fails (HTTP 503, "try again"); the rest of the app keeps
  working, and Status shows that storage's reason. Local and NAS are checked when Status opens; S3 shows the last result.
- **Move files**: preview → copy → verify (SHA-256, size) → switch. If anything fails before the switch, nothing
  changes and files keep opening from the old storage; running it again creates no duplicates. Originals stay until
  you press "Delete originals" (it re-checks both copies first).
- S3 keys are encrypted with the same key as API keys (`ENCRYPTION_KEY` or `<data folder>/secret.key`) and
  never shown again (only the last 4 characters of the access key ID). Back up `secret.key` with the data folder.

### Backup and restore

Admin → **Backup** (admin only), or the command line (`pnpm fieldstack …`, built: `node dist/cli/fieldstack.js …`).

- **What one backup holds** (a single `fieldstack-backup-<time>-<id>.tar.gz`): the whole database (SQLite: a
  consistent copy taken while running; PostgreSQL: one read-only transaction, read by the app itself — `pg_dump` is
  not needed), **the contents of every attachment on every storage (local, NAS, S3)** with SHA-256, the storage
  tables, the settings file with the DB password removed, and a manifest (app and module versions, DB type, migrations,
  row counts, file list, hashes).
- **Keys are not included by default.** The key files `secret.key` (it unlocks saved S3 and API keys) and `jwt.key`
  (sign-in keys) are left out unless you turn it on; keys set as environment variables, the DB password and the tunnel
  token are never included. Keep them somewhere
  safe yourself. The backup stores only a fingerprint so a restore can tell whether the key matches. Without the old
  `secret.key` everything still restores; only saved S3/API keys must be entered again. Without the old `jwt.key`
  everyone just signs in again.
- **Schedule and retention**: daily at 03:30 by default (cron and time zone can be changed), keep the last 7, delete
  ones older than 30 days. Only successful backups count, the newest good backup is always kept, and a failed backup
  (disk full, folder not writable, a storage unreachable) leaves no partial file and deletes nothing. Every attempt is
  recorded with its reason; Status shows the last success and failure.
- **Folder**: `FIELDSTACK_BACKUP_DIR` (absolute path, or `backup.dir` in the settings file), default
  `<data folder>/backups/app`. Put it on another disk (or copy the files elsewhere) — a backup on the same disk is lost
  with that disk.
- **Restore always previews first** and changes nothing until you confirm: hashes, versions (a program older than the
  backup is refused), DB type (SQLite ↔ PostgreSQL is not supported), whether each storage is reachable, files that
  would be overwritten with different content (refused), free space, and whether the key matches. If a NAS path or
  S3 server is missing in the new place, `auto` (default) restores those attachments to local storage and points the
  records there; `original` refuses; `local` puts everything in local storage.
- Before replacing existing data a backup of the current state is taken automatically. If the restore fails before
  the database is switched, the database is untouched and attachments written so far are removed. In the admin
  screen the app pauses briefly while restoring and then asks you to sign in again.

```bash
pnpm fieldstack backup              # make a backup (works while the server runs); --list to list
pnpm fieldstack verify <file>       # check every hash in a backup file
pnpm fieldstack restore <file> --dry-run                 # preview only
pnpm fieldstack restore <file> --yes [--attachments auto|original|local]   # stop the server first
```

To move to a new machine: install the same or a newer version, set the data folder (and `DATABASE_URL` for
PostgreSQL), copy `secret.key` if you kept it, then `restore --dry-run` and `restore --yes` before the first start.

### Data location

Everything the app saves lives under one **data folder**, separate from the program folder.
You can delete and redeploy the program folder; the data stays.

- Location: `FIELDSTACK_DATA_DIR` environment variable. Default: `.fieldstack` in your home folder
  (`~/.fieldstack`, on Windows `%USERPROFILE%\.fieldstack`). Use an absolute path.
- Contents: `installed.lock` (install state), `fieldstack.config.json` (settings — may contain the DB password, so it
  is written owner-readable only), `setup-state.json` (only while installing),
  `db/fieldstack.db` (SQLite, if used), `uploads/` (e.g. ledger receipts), `modules/<name>/` (module data),
  `tunnel.config.json` (only if you save tunnel settings), `jwt.key` (sign-in keys),
  `secret.key` (only after an API key or S3 key is saved — see above).
- At startup the server checks it can write to the data folder. If it can't (wrong owner, read-only disk, full disk),
  it does not start the app or the setup wizard; the log and the page say why and what to do
  (`DATA_DIR_NOT_WRITABLE`), and it checks again by itself after you fix it.
- Older versions kept `installed.lock` / `fieldstack.config.json` in the repository root and receipts in
  `apps/api/data/ledger/receipts`. If those files exist and the data folder has none, the app keeps reading
  them in place (it does not move, overwrite or delete them) and prints a warning at startup. Do not delete them;
  move them as described in "Updating from an older version" below.

### Updating from an older version

Installs from older versions (which kept data inside the program folder) are moved into the data folder with the
migration tool. It moves the repository-root `installed.lock` / `fieldstack.config.json`, `apps/api`'s
`tunnel.config.json`, `data/ledger/receipts/` and `data/database.db` (SQLite), and the receipt locations stored in the DB.

```bash
# 1) Stop the server (including an old version). Keep PostgreSQL running if you use it.
# 2) Preview — shows what goes where, conflicts and sizes; changes nothing
pnpm fieldstack migrate-data --dry-run
# 3) Migrate — backup → copy → verify (hashes, counts) → switch
pnpm fieldstack migrate-data
# 4) Start the server again and check sign-in, entries and receipts
```

- The data folder is `FIELDSTACK_DATA_DIR` (default `~/.fieldstack`); run the tool with the same value as the server.
  If the old install lives in another folder, add `--from <old program folder>`.
- **Originals are never deleted or changed.** An old SQLite file is copied and only the copy is updated. If the
  data folder already has a different file with the same name, the tool stops instead of overwriting. Running it
  again skips what was already moved.
- If it fails midway, it removes the files it created and restores the receipt locations in the DB, leaving the
  **pre-switch state**. Fix the cause and run it again.
- When done, the data folder has `legacy-migration.json` (migration record) and `backups/migrate-data-<time>/`
  (plan, previous DB values, a copy of the original SQLite file), and the app stops reading the old locations.
  Delete the old files yourself once everything works.
- From a build: `cd apps/api && node dist/cli/fieldstack.js migrate-data ...` does the same.
- **Linux install**: after `sudo systemctl stop fieldstack`, run `sudo fieldstack migrate-data --dry-run --from <old folder>`
  (runs as the service user with the same data folder — that user must be able to read the old folder; see [`deploy/linux/README.md`](deploy/linux/README.md)).
- **With Docker**: stop the app, mount the old program folder read-only and run the tool against the same data volume.
  ```bash
  docker compose -f compose.sqlite.yml stop app
  docker compose -f compose.sqlite.yml run --rm --no-deps -v /path/to/old/program/folder:/legacy:ro app \
    node dist/cli/fieldstack.js migrate-data --from /legacy --dry-run   # then again without --dry-run
  docker compose -f compose.sqlite.yml up -d
  ```
  For PostgreSQL use `compose.postgres.yml` the same way, with the DB container running (drop `--no-deps`).
  The tool does not copy data from an old PostgreSQL into the Compose DB — move it first with `pg_dump`/`pg_restore`,
  or point `DATABASE_URL` at the old DB to keep using it. It cannot move data between SQLite and PostgreSQL.
  The container runs as user `node` (uid 1000), which must be able to read the mounted files.

### Settings

Priority: **environment variable > settings file (`<data folder>/fieldstack.config.json`) > default**.
The startup log lists each value and where it came from; admins can also call `GET /admin/settings/sources`
(secrets are masked).

| Setting | Env var | Settings file key | Default |
| --- | --- | --- | --- |
| Data folder | `FIELDSTACK_DATA_DIR` | — | `~/.fieldstack` |
| Listen address | `FIELDSTACK_HOST` | `server.host` | `127.0.0.1` |
| Port | `PORT` | `server.port` | `3000` |
| Database | `DB_PROVIDER`, `DATABASE_URL`, `SQLITE_PATH` | `db.provider`, `db.url`, `db.sqlitePath` | `postgres` (the install wizard saves your choice) |
| Time zone (log times, scheduled jobs without their own zone) | `TZ` | — | this computer's (UTC in Docker) |
| Default language, used when the browser language isn't supported | `DEFAULT_LANGUAGE` (`ko`, `en`) | — | `en` |
| Log level | `LOG_LEVEL` (`error`, `warn`, `info`, `debug`) | — | `info` |
| Public address for share links, invite links, passkeys and single sign-on | `APP_URL` | — | none |
| Origins allowed to call the API (CORS); also the passkey and single sign-on origins when the Security tab leaves them blank | `ALLOWED_ORIGINS` | — | none (same address only) |
| Redirect http to https and send HSTS (needs `TRUST_PROXY`) | `FORCE_HTTPS` | — | `off` |
| Trust proxy | `TRUST_PROXY` | `server.trustProxy` | `off` |
| How long a sign-in lasts, counted from last use | `SESSION_DURATION` (`30m`, `24h`, `7d`) | — | `24h` |
| The same with "Remember me" checked | `SESSION_DURATION_REMEMBER` | — | `30d` |
| Key that encrypts saved S3 and API keys | `ENCRYPTION_KEY` | — | created in `<data folder>/secret.key` |
| Sign-in keys (no need to set) | `JWT_SECRET`, `JWT_REFRESH_SECRET` | — | created in `<data folder>/jwt.key` |
| Install wizard starts a DB itself | `FIELDSTACK_DB_AUTO_SETUP` | — | `on` (`off` in the Docker image and the Linux install) |
| Backup folder | `FIELDSTACK_BACKUP_DIR` | `backup.dir` | `<data folder>/backups/app` |

[`.env.example`](.env.example) lists these with short notes. Docker Compose reads `.env` by itself; when you run the server
directly, pass it with `node --env-file=.env apps/api/dist/index.js`. The app never edits `.env`.

Older names still work: `PUBLIC_URL` (now `APP_URL`), `FIELDSTACK_TRUST_PROXY` (now `TRUST_PROXY`) and
`FIELDSTACK_SECRET_KEY` (now `ENCRYPTION_KEY`). If both are set the new name wins, and the startup log mentions the old one.

Relative SQLite paths are resolved against the data folder. If `DB_PROVIDER` (and `DATABASE_URL` for PostgreSQL)
come from environment variables, the install wizard uses that database, shows the URL with the password masked,
and does not write the URL into the settings file.

### Notifications, personal settings, phone home screen

- **Notifications** (🔔 in the sidebar, bell on phones): in-app only — no phone push or email. Personal notices
  (subscription payment due in 3 days, CSV import results) and admin notices (backup failed, with what to do) are
  shown in separate tabs; users never see admin notices. Each event can be turned on/off in Settings → Notifications.
  Mark as read, clear one or clear all read.
- **Settings** (`#settings`): language, time zone (default: this device), display currency, theme, the
  first screen after sign-in and the order of your modules (sidebar and Home) are saved to your account as soon as you change them, so they follow you to other devices. Password, passkeys and single sign-on are under Settings → Account and sign-in. Times (created,
  backups, notices) use the time zone; dates such as an entry date or a payment date are never shifted. Ledger
  entries keep their own currency; totals are converted to the display currency (see below).
- **Add to home screen (PWA):** the app can be installed from the browser menu. The service worker caches only the
  app shell (HTML·JS·CSS·icons from the build) — never sign-in responses, API responses, receipts or ledger data.
  Without a connection you only see an empty shell. Signing out removes the session and any other cache. When a new
  version is deployed, a "new version" bar appears; press refresh (or close all tabs) to switch.
  Browsers allow this only on `https://` or `http://127.0.0.1` — on a phone, use Tailscale (`tailscale serve`) or
  another HTTPS proxy; plain `http://<LAN IP>` works but cannot be installed.

### Subscription payments, ledger and currencies

- **Scheduled is not spent.** Reaching a due date never creates a ledger expense. A payment becomes real only when you
  press "Paid" (in "payments to confirm" or the **payment calendar** — create one expense / link an existing entry /
  don't record) or when a ledger CSV row is matched to it. You can also mark "not charged this time" or undo.
- **Each payment counts once:** one subscription + due date is one payment, even after a double click, re-importing the
  same CSV or a re-sent event. Separate transactions with the same amount and date are only shown as "similar" candidates
  in the CSV preview and never merged automatically (linking is the default only when the description matches or the
  subscription name matches; you can change each row).
- **Currency:** entries and subscriptions keep their original currency (older entries were filled with the user's display
  currency on update). Ledger totals use the ECB rate of the entry date (Frankfurter, Admin → External APIs), subscription
  monthly totals the latest rate; the rate and its date are shown. Amounts that could not be converted are listed
  separately, not added. Budget limits are not converted (display currency).
- **Time zone:** each subscription can have a billing time zone (default: your personal time zone); payment-due notices
  and "to confirm" use "today" in that zone.

### Media log (anime series and movies)

- A work has Korean/Japanese/English titles and aliases (search ignores spaces, case and katakana/hiragana) and entries
  for seasons, parts, OVA/OAD and movies. Each entry has a status: planned, watching, completed, on hold, waiting for sequel.
- **Rewatches keep history:** every watch is a separate run (1st, 2nd, …) with its own dates and last episode. Unknown
  dates stay empty. "+1 ep" records the next episode in one tap and can be undone (several steps).
- Reviews (text, memo), user-editable categories (TOP Pick / Middle Pick / HOT by default), tags, a collection list
  separate from watching (paper books, ebooks, goods, with quantity) and links (OTT, version, original, wiki).
- Posters and book covers go through the file storage (Admin → Storage, kind `media:poster`).
- **Source books** (manga, novels): total and owned volumes, paper or ebook, attached to a work or on their own.
- **Notion import** (`#media/import`): reads a Notion "Markdown & CSV" export ZIP (HTML exports are refused). You see a preview
  (new, possible duplicate, conflict, not understood) and pick what to import. Importing the same file again adds nothing, and
  reviews you edited in the app are not overwritten. Dates and counts missing from the source stay empty.
- **Work information** (optional): the server asks TMDB, MyAnimeList or Wikidata only when you press "find" or type in the
  search box for adding a title (aliases you wrote are never sent), and you choose what to link. TMDB and MyAnimeList need your own API key (Admin → External APIs); without keys the module works as a plain log.
  What you typed is never overwritten. For a MyAnimeList title the Korean title is looked up on Wikidata by the title's MyAnimeList number (on by default; pause "MyAnimeList 한국어 제목 (Wikidata)" in Admin → External APIs to stop it).

### Network access (default: this computer only)

The API server and the web dev server listen on `127.0.0.1` by default, so other devices cannot connect.

- **Tailscale (recommended):** keep the default and publish the port on your tailnet only:
  `tailscale serve --bg 3000` → open `https://<machine>.<tailnet>.ts.net` (turn off: `tailscale serve --https=443 off`).
  Or listen on the Tailscale address only: `FIELDSTACK_HOST=<your Tailscale IP, 100.x.y.z>`.
- **LAN:** `FIELDSTACK_HOST=0.0.0.0` accepts connections on every network interface. Check your firewall first,
  especially if the computer has a public IP.
- **Behind Tailscale Serve or a reverse proxy:** set `TRUST_PROXY=on`. Otherwise the sign-in limits see
  every visitor as the proxy's address (in Docker: the 172.x gateway) and count them together. `on` trusts
  `X-Forwarded-For` only from loopback and private-network addresses; to narrow it, list addresses or CIDRs
  (`127.0.0.1,172.16.0.0/12`). Leave it off when clients can reach the app without the proxy (for example direct LAN
  publishing), because they could fake the header.
- **Web dev server (`pnpm dev`):** uses the same `FIELDSTACK_HOST`. To open it by a host name
  (e.g. Tailscale MagicDNS), also set `FIELDSTACK_ALLOWED_HOSTS=<name>[,<name>...]`.

---

## Documentation

📚 [Official Documentation](https://docs.fieldstack.dev) (in preparation)<br>
🏪 [Marketplace](https://marketplace.fieldstack.dev) (in preparation)<br>
💬 [Community Discord](https://discord.gg/5m4aHKmWgg)

---

## License

MIT License - see [LICENSE](LICENSE) for details

**Copyright © 2026 PSquare DIVISION**<br>
**Developed and maintained by PSquare DIVISION**

# AGENTS.md - Fieldstack Agent Guide

This file provides high-signal, repo-specific guidance for AI agents working in the Fieldstack repository. Read this before taking action to avoid architectural mistakes.

## Project Status & Environment
- **Current Plan (single source of truth, since 2026-12-22)**: `D:\5. Development\A. Project\Fieldstack-Project\Fieldstack Project\Current_Plan.md` (Obsidian vault, outside this repo). Read it before starting work. It holds goals, principles, verified current state, refactoring steps with done-criteria, and open questions. Progress steps (Phase or step numbers) are not tracked in this file — point to the plan instead (Current_Plan chapter 7).
- **Design docs (vault)**: The former `docs/` folder was moved to the vault. The vault's `v2_FINANCIAL-LEDGER/` is the **original plan and design**, being corrected in place to match the current code and decisions (decision list: `v2_FINANCIAL-LEDGER/architecture/01-decisions.md`). Docs not yet corrected may differ from the code, and their Phase numbers and checkboxes are not instructions — order and done-criteria come from `Current_Plan.md`.
- **Finished records (vault `history/`)**: records of finished refactoring steps, `legacy_archive/` and the old `TODO.md` (now `history/TODO.md`; its open items moved to Current_Plan 3-2). Not edited.
- **Refactoring request** (`Fieldstack_Refactoring_Claude.md`, vault): reference material, not the final word — owner decisions win where they differ.
- **Workspace**: pnpm 11 workspace (version pinned in root `package.json` `packageManager`, Node.js 22+). pnpm settings live in `pnpm-workspace.yaml` (`nodeLinker: hoisted`, `allowBuilds`) — pnpm 11 ignores non-auth settings in `.npmrc`. Hoisting is required: `modules/*` are not workspace packages and resolve dependencies from the root `node_modules`.
- **References**: `CLAUDE.md` (this repo), `Current_Plan.md` (vault), design tokens in `apps/web/src/styles/global.css`.

## Developer Commands

### Development Servers
- `pnpm dev` — Runs web + api in parallel (includes setup wizard).
- `pnpm dev:web` / `pnpm dev:api` — Run frontend or backend individually.
- `pnpm storybook` — Runs Storybook for `@fieldstack/controls` on **port 6007**.

### Testing & Verification
- `pnpm test` — Runs all tests recursively using Vitest.
- `pnpm --filter <package> test` — Run tests for a specific workspace package (e.g., `api`, `core`).
- `pnpm exec vitest run <path/to/test.ts>` — Run a single test file.
- `pnpm lint` — Run ESLint across all workspace packages.
- `pnpm typecheck` — Run TypeScript compiler checks. Run `pnpm build` first: workspace packages resolve `@fieldstack/core`/`controls` from their `dist/`.
- `pnpm build` — Builds core → controls → web → api, then copies the web build to `apps/api/public` via `scripts/copy-frontend.js`. The api build also copies core migrations to `dist/migrations/core` and compiles `modules/*/backend` into `apps/api/dist/modules` (`apps/api/scripts/build-modules.mjs`, transpile-only — module backends do not pass a type check yet).
- Module backend tests (`modules/*/backend/**/*.test.ts`) run as part of `apps/api` tests.
- CI (`.github/workflows/ci.yml`) runs install → build → typecheck → test → Proxmox helper test (`deploy/proxmox/test-preview.sh`, fake commands). Lint is not in CI yet (existing lint errors).

## Architecture Quirks

### Frontend (`apps/web`)
- **Hash Routing**: Uses Hash-based routing (`#login`, `#home`, `#admin`, `#notifications`, module routes such as `#ledger/import`) managed by a custom state machine in `apps/web/src/main.tsx` (`effectiveRoute`); route lists in `apps/web/src/routeConfig.ts` and `moduleRegistry.tsx`.
- **Auth State**: Authentication and session state are persisted in `sessionStorage` using the `fs_` prefix (e.g., `fs_auth`, `fs_admin`).
- **No dev accounts**: There are no built-in or mock accounts; login always goes through the real API. Never add shared dev/demo accounts or passwords.
- **`@fieldstack/core` import rule**: Web app must always import from `@fieldstack/core/browser`, never from `@fieldstack/core` directly. The default entry pulls in Node.js-only packages (jsonwebtoken, bcryptjs, otplib) which break Vite bundling. The `/browser` entry exports only browser-safe modules (types, utils).

### Backend (`apps/api`)
- **Dynamic Module Loading**: Backend modules are dynamically scanned and loaded via `apps/api/src/loader/index.ts`.
- **Versions**: The root `package.json` is the source. Change it with `pnpm version:set <version>` (copies to apps and packages; a test fails if they differ). Built-in modules have their own version in `module.json`. Read and compare versions only through `apps/api/src/version.ts` (`semver`). Channel naming: README "Versions and channels".
- **Module Requirements**: A backend module will only be loaded if it has a valid `module.json` manifest with `"enabled": true`. Its optional `icon` is an icon name from `packages/controls/src/icons.ts` (e.g. `"wallet"`), not an emoji; a missing or unknown value falls back to the default icon.
- **Auth Routes**: `POST /auth/login`, `/auth/totp/verify`, `/auth/pin/verify`, `/auth/password/change`, `/auth/password/recovery/issue`, `/auth/password/recovery/confirm`, `/auth/refresh`, `/auth/logout`, `/auth/totp/enroll`, `/auth/totp/confirm`. Passwords and the admin PIN are hashed with `bcryptjs` (not Argon2).
- **Shared Link Routes**: `POST|GET /core/share`, `DELETE /core/share/:token`, `GET|PATCH /core/share/settings`, `GET /s/:token` (public).
- **Settings & data location**: Read settings only through `src/config/settings.ts` (env var > `<data dir>/fieldstack.config.json` > default; each value records its source). All persistent data goes under the data dir (`FIELDSTACK_DATA_DIR`, default `~/.fieldstack`, see `src/config/data-paths.ts`) — never write to `process.cwd()` or the repo. Modules get locations via `services.dataPaths`. Files in the old locations are read-only; the migration tool `pnpm fieldstack migrate-data` (`src/migrate/legacy-data.ts`, `src/cli/fieldstack.ts`) moves them, after which (`legacy-migration.json` in the data dir) the app stops reading old locations (`paths.legacyRetired`).
- **`.env` list**: startup defaults only, listed in `.env.example` (`TZ`, `DEFAULT_LANGUAGE`, `LOG_LEVEL`, `APP_URL`, `ALLOWED_ORIGINS`, `FORCE_HTTPS`, `TRUST_PROXY`, `SESSION_DURATION`, `SESSION_DURATION_REMEMBER`, `ENCRYPTION_KEY`). Renamed variables keep working through `src/config/env-names.ts` (`renamedEnvValue`); never read `process.env` for these elsewhere. JWT secrets come from the environment or are created in `<data dir>/jwt.key` (`src/config/jwt-secrets.ts`).
- **Browser session**: the web app stores the sign-in only through `authSession` (`packages/core/src/browser-session.ts`): sessionStorage normally, localStorage with "Remember me".
- **Default listen address**: API and web dev server listen on `127.0.0.1` (`FIELDSTACK_HOST` to change).
- **Server modes**: one HTTP server; `src/runtime.ts` swaps the handler between setup / starting / app / error modes in-process (no `process.exit` restart after install or factory reset). App startup (migrations, modules, scheduler) runs once per start and is torn down on shutdown. The last event of `POST /setup/complete` carries the first admin's session, only in the response that finished the install. Setup APIs require the setup code (`x-setup-code`, printed in the console or `FIELDSTACK_SETUP_CODE`). Admin-only APIs use `requireAdmin`.
- **Docker**: root `Dockerfile` (multi-stage; `pnpm deploy` keeps only the api's production deps; runs as non-root `node`; data in the `/data` volume; healthcheck `/health/ready`). Production examples `compose.sqlite.yml` / `compose.postgres.yml` (published on 127.0.0.1, DB port not published); `docker-compose.yml` is a dev-only database. The image sets `FIELDSTACK_DB_AUTO_SETUP=off` and `FIELDSTACK_RUNTIME=container`. Real client IPs behind a proxy: `TRUST_PROXY` (default off).
- **Linux install**: `deploy/linux/` (`build-release.sh` → a `.tar.gz` with only what runs, `install.sh install|rollback|list|uninstall`, `fieldstack.service`, `fieldstack.env.example`, admin wrapper `fieldstack-cli.sh`). Program in `/opt/fieldstack/releases/<id>` + `current`, data in `/var/lib/fieldstack`, settings and secrets in `/etc/fieldstack/fieldstack.env`, service user `fieldstack`. Usage: `deploy/linux/README.md`. Files there are LF (`.gitattributes`).
- **Proxmox VE (untested on real hardware)**: `deploy/proxmox/` — `fieldstack-pve.sh lxc|vm` (run on the host; only creates the guest, preview by default, `--yes` to apply, never overwrites an existing ID, disk or data folder), tests `test-preview.sh` (fake pct/qm), systemd drop-in `lxc-systemd-override.conf` for unprivileged LXC. Inside the guest install with `deploy/linux/install.sh` (VMs may use Docker). Usage and the untested list: `deploy/proxmox/README.md`.
- **Railway (never deployed for real)**: Korean guide only, `deploy/railway/README.md` (no config file — Railway Config as Code is deprecated). Root `Dockerfile`, health check `/health` (`/health/ready` is 503 before setup), volume at `/data` + `RAILWAY_RUN_UID=0` (volumes are root-owned), `PORT` from Railway, first setup through a `railway ssh` port forward.
- **SQLite**: `SqliteProvider` handles `$n` params, boolean values, BOOLEAN columns as true/false and serialized transactions; the migration runner emulates `ADD COLUMN IF NOT EXISTS` on SQLite. Write new SQL that works on both PostgreSQL and SQLite and compare both, like the modules' `sqlite-compat.test.ts`.
- **CJS/ESM interop**: `apps/api` is CJS (`module: Node16`). Import types from `@fieldstack/core` using `import type ... with { "resolution-mode": "import" }`. Value imports use dynamic `import('@fieldstack/core')`.

### Shared & UI Packages
- **`packages/controls`**: All P0/P0.5 components are implemented (`ready: true`) except `combobox` (`Select` covers single choice), plus `data-table` (P1) — see `CONTROL_DESCRIPTORS`. Styled with `fs-` prefixed CSS classes and design tokens. Use `@fieldstack/controls` in `apps/web` — do not write inline component styles in views.
- **`packages/core`**: Has two entry points — `@fieldstack/core` (full, server-only) and `@fieldstack/core/browser` (browser-safe subset). Always use the correct entry for the target environment. Working DB providers are PostgreSQL and SQLite only; Supabase and MongoDB are later goals and only "not yet implemented" stubs for now (vault decision #24).
- **Styling**: no Tailwind — per-view CSS files plus the CSS variables in `apps/web/src/styles/global.css` (vault decision #25). Variable names come from `global.css`; there are no `--fs-*` variables.
- **Inter-module Communication**: Direct module-to-module imports are strictly forbidden. All cross-module communication must use the Event Bus.

## Strict Code Rules

- **TypeScript Strictness**: **NEVER** use `any`, `@ts-ignore`, or `@ts-expect-error`. If types are wrong, fix the types.
- **Imports**: 
  1. External libraries (`react`, `express`)
  2. Internal workspace packages (`@fieldstack/core`, `@fieldstack/controls`)
  3. Relative imports (`./`, `../`)
  - Always use `import type` when importing types/interfaces.
- **Naming Conventions**:
  - Components / Types / Interfaces: `PascalCase`
  - Hooks: `useCamelCase`
  - Constants: `UPPER_SNAKE_CASE`
  - Files / API Routes: `kebab-case`
- **Validation**: Use Zod for schema and input validation.
- **Error Handling**: Never leave empty `catch` blocks. Frontend should present user-friendly errors; backend should throw explicit HTTP statuses. Never log sensitive tokens.

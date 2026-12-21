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

- Working in code today: core auth (email/password, TOTP 2FA, admin PIN), setup wizard, module system, **Ledger** and **Subscription** modules.
- Next up: a clean-install baseline, data-location cleanup, Docker deployment, and migration of existing installs.
- Progress percentages are no longer tracked here. The current plan, steps, and done-criteria live in a single plan document maintained outside this repo:
  `D:\5. Development\A. Project\Fieldstack-Project\Fieldstack Project\Current_Plan.md`

---

## Tech Stack

| Layer | Technology |
| ----- | ---------- |
| Frontend | React 19, Vite, TypeScript (strict) |
| Backend | Node.js, Express 5, tsx |
| Database | PostgreSQL (primary) · SQLite via `better-sqlite3` |
| Auth | JWT, TOTP 2FA, Argon2id |
| i18n | i18next · react-i18next (ko / en) |
| Scheduler | node-cron (Core Scheduler with DB logging) |
| Exchange rates | Frankfurter API (DB-cached) |
| Monorepo | pnpm workspaces |
| Testing | Vitest |
| UI Components | `@fieldstack/controls` (internal), Storybook |
| Styling | CSS custom properties (design token system) |
| Tunneling | Cloudflare Tunnel (Quick / Named) |

---

## Getting Started

> **A production deployment guide will be published after the deployment refactoring (Docker / install cleanup).**<br>
> Until then, you can run the project locally in development mode.

### Local Development

```bash
git clone https://github.com/fieldstack-project/fieldstack.git
cd fieldstack
pnpm install

# Start PostgreSQL (Docker required)
docker-compose up -d

# Run dev server (web + api in parallel)
pnpm dev              # web + api (includes install wizard)
pnpm dev:bypass       # skip install wizard — 정리 예정(2단계): not defined in package.json yet
# → Web:  http://localhost:5173
# → API:  http://localhost:3000

# Storybook (UI components)
pnpm storybook        # http://localhost:6007
```

**Dev mock accounts** — 정리 예정(2단계): these accounts are no longer in the current code

| Role | Email | Password |
| ---- | ----- | -------- |
| Admin | `admin@fieldstack.dev` | `Admin1234!` |
| User | `user@fieldstack.dev` | `User1234!` |

---

## Documentation

📚 [Official Documentation](https://docs.fieldstack.dev) (in preparation)<br>
🏪 [Marketplace](https://marketplace.fieldstack.dev) (in preparation)<br>
💬 [Community Discord](https://discord.gg/5m4aHKmWgg)

---

## License

MIT License - see [LICENSE](LICENSE) for details

**Copyright © 2026 Fieldstack Project Contributors**<br>
**Developed and maintained by PSquare DIVISION**

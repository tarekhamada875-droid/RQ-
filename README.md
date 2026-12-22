# RQ

RQ is an Arabic-only garage-management PWA. Garages manage vehicle entry/exit **fully offline** on the phone's local notebook, and subscribe through time-based packages (the garage buys days, not credits) that the admin activates.

## Architecture

```text
Cloudflare Pages frontend -> Cloudflare Worker API (Hono) -> Cloudflare D1 (SQLite)
             ^
             └── the garage phone's offline notebook (IndexedDB) — visits, counts, revenue
```

- **Visits are local.** Check-in, check-out, and deletion run on the phone and never touch the server. The notebook runs the same canonical rules the server doors run (`shared/domain/`).
- **Online moments** (app open / reconnect / foreground) sync garage flags, prices, the immutable package expiry, and the subscriber list via a watermark delta (only what changed).
- **Money is server-owned.** The admin defines the package catalog and activates packages (extending `garages.packageEndsAt`, Cairo-midnight expiry); the phone learns only that expiry date and refuses new check-ins once it passes — check-outs always work. Delegates onboard garages and sell packages; a delegate-created garage earns its creating delegate **50 EGP for every 400 EGP of cumulative package spending** — there is no separate per-package commission.
- The Worker owns authentication (HMAC sessions, 5-digit PINs, DO-backed rate limiting), authorization, garage scope, and every financial write through idempotent D1 write doors. The browser performs zero direct database access.

Current rules and decisions are in [`docs/PROJECT.md`](docs/PROJECT.md).

## Development

Use Node.js 22 and npm:

```bash
npm ci
npm run dev
```

The backend is Cloudflare Workers only. `npm run dev` starts the Vite frontend; on localhost it proxies `/api` to `http://127.0.0.1:8787`. For local API work and the E2E browser smoke, run the dev-only local API harness (`npm run dev:api`): it executes the real Worker route graph under Node against a local in-memory D1 (better-sqlite3) and is never deployed. `npm run dev:worker` instead serves the production-built Worker bundle under wrangler.

The API's behavior is exercised continuously by the test suite (`npm run test`), which runs the real Worker route graph against a local D1 test harness (better-sqlite3 in-memory). The offline notebook has its own test suite under `src/offline/` and `src/hooks/`.

Full local validation (clean install, tests, rules, typecheck, production build, artifact smoke, and maintainability):

```bash
npm run ci:check
git diff --check
```

Use synthetic emulator data locally. Never commit `.env` files, service-account files, private keys, tokens, or real customer data.

## Canonical documents

- [`docs/PROJECT.md`](docs/PROJECT.md) — current product model and architecture
- [`docs/LAST-PLAN-BEFORE-PRODUCTION.md`](docs/LAST-PLAN-BEFORE-PRODUCTION.md) — completed production plan and resolved decisions (historical record)
- [`docs/SECURITY.md`](docs/SECURITY.md) — security and authorization invariants
- [`docs/RELEASES.md`](docs/RELEASES.md) — branch, PR, validation, and deployment workflow
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — load model, monitoring, backup, restore, and rollback
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — contribution rules
- [`AGENTS.md`](AGENTS.md) — engineering safeguards
- [`docs/testing/`](docs/testing/) — emulator, browser-fixture, and contract-test guidance (historical evidence)

Do not rely on old handoff notes, dated release narratives, or generated build output as project instructions.

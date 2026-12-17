# GB Retail — Production Deploy Checklist

## Production topology (current)

```
browser ──► https://gbretail-pos-web.vercel.app        (Vercel, Next.js POS)
             ├── /            Next.js POS UI
             └── /api/*       Next rewrites server-side to
                              https://gbretail-backend-api.vercel.app
                              (standalone Hono container)
                                  → Neon Postgres (USE_NEON=1)
```

The API runs in its own Vercel container project, `gbretail-backend-api`. The
POS sets `API_PROXY_TARGET` to that origin (Production and Preview) and rewrites
`/api/*` to it, so auth cookies stay first-party on the POS origin. In
development, set `NEXT_PUBLIC_API_URL=http://localhost:4000` instead; never set
that value on Vercel. `next.config.ts` fails the production build if neither
variable is present.

The old in-project mount (`@gbretail/backend/app` via `src/app/api/[...path]/
route.ts`) and the Cloudflare Worker are retired; both are kept out of the
active path.

## Prerequisites
- Vercel account with access to the `gbretail-pos-web` and `gbretail-backend-api` projects
- Neon Postgres (free tier OK) — use the pooled/HTTP URL with `USE_NEON=1`
- Optional: custom domains — free `*.vercel.app` URLs work without one

> **Vercel gotcha:** the POS project's **framework preset must be `nextjs`**.
> A project created with `vercel project create` leaves it empty, and Vercel then
> builds it as a *static* site (it serves the repo's `public/` folder and never
> creates the serverless function) — every URL answers `NOT_FOUND`.
> Check: `vercel project inspect <name>` → "Framework Preset: Next.js".

> **Second gotcha — local `.env` files:** the Vercel CLI uploads them, and Next
> inlines `NEXT_PUBLIC_*` at build time. A developer `.env` containing
> `NEXT_PUBLIC_API_URL=http://localhost:8080` once made the deployed UI call
> localhost even though every server-side curl check passed. The POS repo now
> has `.vercelignore` (`.env`, `.env.*`) and its `build` script runs
> `scripts/check-client-bundle.mjs`, which fails the build if any absolute
> localhost URL reaches `.next/static`. Never set `NEXT_PUBLIC_API_URL` on the
> Vercel project — the rewrite handles `/api/*` on the same origin.

## Step 1: Configure environment variables

### Backend container (`gbretail-backend-api`, Vercel Production)
```bash
DATABASE_URL=postgresql://user:pass@host/dbname?sslmode=require
JWT_ACCESS_SECRET=<strong-random-min-32-chars>
JWT_REFRESH_SECRET=<different-strong-random-min-32-chars>
CORS_ORIGIN=https://gbretail-pos-web.vercel.app
USE_NEON=1
NODE_ENV=production
```

Preview builds do not inherit Production values; a backend preview needs its own
`DATABASE_URL`, JWT secrets, `USE_NEON`, `NODE_ENV` and `CORS_ORIGIN`.

### POS (`gbretail-pos-web`, Vercel Production + Preview)
```bash
API_PROXY_TARGET=https://gbretail-backend-api.vercel.app
```
`NEXT_PUBLIC_API_URL` must be **unset** on Vercel. POS preview deployments proxy
to the production backend, so treat a preview as having write access to
production data.

## Step 2: Apply database migrations

```bash
cd gbretail-backend
npx prisma generate
npx prisma migrate deploy
```

This applies all migrations from `prisma/migrations/` (baseline → online
storefront → hardening → batch/expiry → MasterProduct/ShopProduct).

## Step 3: Seed initial data

```bash
npx tsx prisma/seed.ts
```

## Step 4: Deploy backend, then POS

```bash
cd gbretail-backend && vercel --prod          # gbretail-backend-api
cd ../gbretail-pos && vercel --prod           # gbretail-pos-web
```

Deploy the backend first so the rewrite target is live when the POS build is
created (the target is resolved at build time).

Verify: `curl https://gbretail-backend-api.vercel.app/api/health` and
`curl https://gbretail-pos-web.vercel.app/api/health` should both be `200`.
For authenticated verification of the rewrite (cookies, refresh), run
`npm run smoke:proxy` in `gbretail-pos` with `SMOKE_EMAIL` / `SMOKE_PASSWORD`
set to a real account.

## Monitoring and rollback

- Health: `GET /api/health` on both origins.
- If the POS rewrite breaks, repoint `API_PROXY_TARGET` and redeploy the POS;
  no backend redeploy is needed.
- If the backend container is bad, redeploy the last known-good `gbretail-backend-api`
  deployment from the Vercel dashboard; the POS keeps its current target.

## Cloudflare Worker (legacy — retire, do not deploy)

`gbretail-backend` on Cloudflare is obsolete: production traffic goes to the
Vercel container. Once `wrangler` is authenticated, remove the live worker:

```bash
npx wrangler deployments list gbretail-backend
npx wrangler delete gbretail-backend
```

`wrangler.toml`, `src/worker.ts`, the `dev:edge` script and the `wrangler`
devDependency are retained only for local edge debugging; do not deploy them.

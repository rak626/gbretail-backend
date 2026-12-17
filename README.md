# gbretail-backend — Hono API

Core system for GB Retail. Two frontends talk to it (same tables, same inventory):
- `gbretail-pos` (local shop machine, staff billing) → authed `/api/*`
- `gbretail-online` (customer storefront) → public `/api/store/*` (channel=online)

Standalone backend extracted from `gbretail-pos`. Production runs as a stateless Vercel Container; the POS proxies `/api/*` to it server-side so auth cookies stay first-party. Cloudflare Workers remain a legacy/optional runtime.

## Stack
- **Runtime:** Hono 4.x — Vercel Container (production), Node via `@hono/node-server` (local/dev), Cloudflare Workers (legacy)
- **DB:** Prisma 7 + Neon HTTP (`@prisma/adapter-neon`) for edge, `pg` + `@prisma/adapter-pg` for local Node
- **DB URL modes:**
  - Local Node: `postgresql://postgres:postgres@localhost:5432/gbretail`
  - Edge Neon: Neon pooled URL + `USE_NEON=1`
  - Accelerate: `prisma://...` (auto-detected)

## Env

```bash
cp .env.example .env
# Edit DATABASE_URL, CORS_ORIGIN
```

## Dev

```bash
npm install
npm run db:generate
npm run db:migrate   # local Node only
npm run db:seed
npm run db:backfill  # legacy NULL shopId -> shop_default
npm run typecheck    # src + prisma + scripts
npm run build        # tsc -p tsconfig.build.json -> dist/
npm start            # node dist/index.js (run build first)
npm run dev          # Node :4000 via @hono/node-server
npm run dev:edge     # Wrangler :8787 (edge isolate, src/worker.ts)
```

## Deploy

### Vercel Container (production)

The `gbretail-backend-api` Vercel project builds `Dockerfile.vercel`, generates the Prisma client during the build, and runs `npm start` on `$PORT`. The container is stateless: `DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `USE_NEON`, `NODE_ENV` and `CORS_ORIGIN` (including the POS origin) come from Vercel env vars. Migrations and seed run from the CLI, not from the image.

```bash
vercel --prod
```

Runtime env must be set on the Vercel project for **Production**. Preview builds
do not inherit those values: a backend preview needs its own `DATABASE_URL`,
JWT secrets, `USE_NEON`, `NODE_ENV` and `CORS_ORIGIN`, or it will fail at runtime.

### Cloudflare Workers (legacy / optional)
```bash
wrangler secret put DATABASE_URL   # Neon URL
wrangler deploy
```

`gbretail-backend` on Cloudflare is legacy: production traffic now goes to the
Vercel container. It should be retired once `wrangler` is authenticated:

```bash
npx wrangler deployments list gbretail-backend
npx wrangler delete gbretail-backend
```

### Vercel Edge
Set `DATABASE_URL=prisma://...` (Accelerate) and `USE_NEON=0`, then `vercel deploy`.

## API

All routes under `/api`:

- `GET  /api/health` — DB check (sanitized 503)
- `GET  /api/stats`
- `GET  /api/auth/login|refresh|logout|me|verify` — cookies + Bearer, refresh via cookie or body.refreshToken
- `GET  /api/shops` + `POST /api/shops` (SUPER_ADMIN; code auto-assigned `GB-SHOP-1001…`, immutable) + `GET/PATCH/DELETE /api/shops/:id` (+ `POST /:id/restore`; only SUPER_ADMIN can toggle `isActive`)
- `GET  /api/counters` + `POST` + `GET/PATCH/DELETE /:id` (+ `POST /:id/restore`)
- `GET  /api/users` + `POST` + `GET/PATCH/DELETE /:id` (+ `POST /:id/restore`, `POST /:id/revoke-sessions`)
- `GET  /api/analytics/*` — sales, profit, staff, stock
- `GET  /api/products?search&category&limit&page&stock&sortBy&sortOrder` + `POST /api/products` + `GET/PATCH/DELETE /api/products/:id` (+ `POST /:id/restore`; barcode unique per shop)
- `GET  /api/customers?q&limit` + `POST /api/customers` + `GET/PATCH /api/customers/:id`
- `GET  /api/orders?page&limit&customerId&paymentMethod&search&date` + `POST /api/orders` + `GET /api/orders/:id` + `GET /api/orders/next-number` (preview only) + `PATCH /api/orders/:id/status` (online flow: pending→confirmed→packed→out_for_delivery→delivered|cancelled; `?channel=pos|online&fulfilment&status` filters)
- `GET  /api/ledger?filter&q&customerId&page&limit&due` + `GET /api/ledger/due-today?q&includeOverdue` + `POST /api/ledger` + `GET/PATCH/DELETE /api/ledger/:id`
- `GET  /api/store/cities` + `GET /api/store/shops?city` + `GET /api/store/shops/:id` + `GET /api/store/shops/:id/products` (public, online-only catalog, no costPrice)
- `POST /api/store/register|login|logout` + `GET /api/store/me` (customer auth on shared Customer row — POS sees online customers by phone) + `POST /api/store/orders` (channel=online, COD, shared stock) + `GET /api/store/orders/mine`

SUPER_ADMIN shop scoping: `x-shop-id` header (merged in requireAuth) or `?shopId=` query.

Frontend: local dev sets `NEXT_PUBLIC_API_URL=http://localhost:4000`; production leaves it unset so `/api/*` stays same-origin and the POS rewrites those requests to the backend container (`https://gbretail-backend-api.vercel.app`).

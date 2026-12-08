# apps/platform-admin

The Morbeh platform admin: the internal dashboard for the Morbeh team (merchant list and Merchant 360).
A server-rendered Next.js app that calls the Runtime API (`apps/runtime`, served by `apps/admin`'s
`/platform/*` routes) over HTTP. It never talks to a database or a `services/*` package directly.

**PA-1 is read-only.** There are no write screens. Every number is a real fact from the runtime or an
explicit "not available"; there is no sample data and no estimate.

## Rules

- **Server-only runtime calls.** Every request to the runtime happens in a Server Component or a route
  handler, never in browser JS (the runtime has no CORS, and the bearer credential must never reach client
  code). A `"use client"` file imports from `@/lib/api/*` with `import type` only; shared values live in
  client-safe modules.
- **Locked brand.** `globals.css`, `icon.svg`, `brand-mark.tsx` and their tests are byte-identical copies of
  admin-web's and are never edited; `layout.tsx` differs from admin-web's in exactly three places (the
  dropped IBM Plex Arabic imports, `metadata.title`, `metadata.description`). Use `@platform/ui` and
  semantic token classes only: no hex colours, no new fonts, pill buttons through `rounded-button`.
- **i18n.** `src/messages/en.ts` is the source of truth; `ar.ts` must carry every key (a missing key is a
  type error and fails `src/lib/i18n.test.ts`). Logical RTL classes only (`ms- me- ps- pe- start- end-`);
  every merchant or store name and domain is rendered inside `<bdi dir="auto">`.
- **Unavailable is not zero.** A fact that could not be read renders through `Unavailable`, never `0` and
  never blank.

## Environment

| Variable                                            | Purpose                                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------------------- |
| `APP_ENV`                                           | Environment name; outside local/development the other variables are required.    |
| `RUNTIME_API_URL`                                   | Base URL of the Runtime API (default `http://localhost:3080` in development).    |
| `AUTH_ISSUER_URL`, `AUTH_JWKS_URL`, `AUTH_AUDIENCE` | Session verification; same values as admin-web.                                  |
| `PLATFORM_ADMIN_TENANT_ID`                          | The platform tenant id; must equal the runtime's tenant default id.              |
| `PLATFORM_ADMIN_ORIGIN`                             | Public origin of this app, used to build redirects (`src/lib/public-origin.ts`). |

The session variables and `.env.example` entries arrive with sign-in (Task 6). Only `PLATFORM_ADMIN_ORIGIN` is read by this scaffold.

## Run

```bash
pnpm --filter platform-admin dev        # http://localhost:3300
pnpm --filter platform-admin test
pnpm --filter platform-admin typecheck
pnpm --filter platform-admin lint
```

The app listens on port **3300** (3000 storefront, 3100 admin-web, 3200 collector). Health check:
`GET /api/healthz`.

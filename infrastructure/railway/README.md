# Railway deployment — Runtime API + Storefront

> Step (1) of the storefront recovery plan: get the Runtime API actually serving HTTP in a hosted
> environment so the storefront reads live data instead of its Sprint 0.1 fallback text.

**Every service is configured on the service itself. There is no root `railway.json`, on purpose.**

Each service sets two things in Railway:

| Service          | Variable `RAILWAY_DOCKERFILE_PATH`                | Start command (Settings → Deploy)                                 |
| ---------------- | ------------------------------------------------- | ----------------------------------------------------------------- |
| `runtime-api`    | `infrastructure/docker/runtime.Dockerfile`        | none — the image default is the API                               |
| `worker`         | `infrastructure/docker/runtime.Dockerfile`        | `sh -c "cd /app/apps/runtime && node --import tsx src/worker.ts"` |
| `storefront`     | `infrastructure/docker/web.Dockerfile`            | none — the image default is the storefront server                 |
| `admin-web`      | `infrastructure/docker/admin-web.Dockerfile`      | none — the image default is the merchant dashboard server         |
| `platform-admin` | `infrastructure/docker/platform-admin.Dockerfile` | none — the image default is the Morbeh team dashboard server      |

`RAILWAY_DOCKERFILE_PATH` is Railway's documented service variable for "the path to the file"
(Dockerfiles guide). Without it a service falls back to Railpack, which fails on this monorepo with
`No start command detected`; Railpack's own line `Found workspace with N packages` then names the
branch it read (`main` has 82, `morbeh/w0-w17-w12` has 83).

**Why not a root `railway.json`.** Railway: "Configuration defined in code will always override
values from the dashboard." A root config file therefore decides the Dockerfile, start command and
health check of EVERY service built from this repo, and nothing set on a service can override it.
One existed for two days, and both ways it bit are why it is gone: it pinned the API's start
command, so the worker service ran `src/api.ts` and logged `api listening`; and it pinned the
runtime Dockerfile, so the storefront, which needs `web.Dockerfile`, could not have been built at
all. `apps/runtime/src/railway-config.test.ts` fails if one is added back.

**Why not per-service config files either.** Railway has deprecated config-as-code ("Existing config
files keep working until 2026-12-01") and "starting 2026-08-28, services that have never used Config
as Code cannot opt in" — every service created since. The Config-as-code field is still visible in
their settings and does nothing. The `*.railway.json` files in this directory are kept as the record
of what each service should run, nothing more.

**Why the worker's start command looks like that.** A command typed into the dashboard runs from
`/app`, not the image's `WORKDIR` — so `tsx` does not resolve without the `cd` — and in exec form,
not through a shell — so the `cd` needs `sh -c`. The image defaults need neither, because they keep
their `WORKDIR`.

**Health check.** With no config file, set **Healthcheck Path** on the service if you want Railway to
wait for one before switching traffic: `/healthz` for the API and the worker, `/api/healthz` for the storefront.

**`preDeployCommand` never ran** on this project while a root config carried one (`prisma migrate
deploy`), and three migrations stayed unapplied through several deploys while the API reported
healthy. Migrations are a manual step — §8.1, from the service's Console.

Both Dockerfiles expect the **monorepo root** as build context, which is Railway's default.

---

## 1. Why `APP_ENV=local` — read this before deploying

`startApi` (`apps/runtime/src/api.ts:130`) throws unconditionally when `APP_ENV !== "local"`:

```
api: no production MfaProviderResolver is configured. The in-memory reference TOTP
provider (hardcoded validCode) must never answer MFA challenges outside APP_ENV=local (C2-4).
```

Three more guards behind it do the same for the PSP (V-1), Licensing billing (M2-3), and Media
object storage (M2-2). This is deliberate fail-closed design, not a bug — the platform refuses to
advertise production behaviour it does not have.

**Consequence: `APP_ENV=local` is currently the only value that boots.** That is the correct
setting for this deployment, whose stated purpose is verifying that the wired contexts answer HTTP.
It is a **demo/verification environment, not production**, and must be labelled as such. Lifting it
means building a real MFA provider, wiring Stripe, S3, and an Ory Kratos/Keto stack — separate work.

`APP_ENV=local` also relaxes two things that would otherwise block boot:

- `KETO_READ_URL` unset ⇒ permissive `accessControl` (`composition.ts:168`). Admin routes are
  therefore **unauthorized-by-default in this environment** — do not expose admin paths publicly.
- `KETO_WRITE_URL` / `KRATOS_PUBLIC_URL` / `KRATOS_ADMIN_URL` are not required (`config.ts:187`).

**Once this service has a public domain, that relaxation is reachable by anyone.** Measured against
the live deployment on 2026-10-01, unauthenticated, with nothing but the hostname:

| Path            | Status | What comes back                                                        |
| --------------- | ------ | ---------------------------------------------------------------------- |
| `/openapi.json` | 200    | 244 KB — the entire API surface, every route and schema                |
| `/docs`         | 200    | the Swagger UI over it                                                 |
| `/readyz`       | 503    | the database host and the driver's literal authentication-failure text |
| `/metrics`      | 200    | process memory and request counts                                      |

**G-82 is closed — by a separate switch, not by `APP_ENV`.** The rows above were gated on
`APP_ENV === "local"`, the one value that boots, so a public domain was the "local" case. The gate is
now `resolveApiExposure` (`apps/runtime/src/api-exposure.ts`): open only on a developer machine
(`APP_ENV=local` and no `NODE_ENV=production`), **closed in this image** (`runtime.Dockerfile` sets
`NODE_ENV=production`). Closed means `/openapi.json` and `/docs` do not exist (404), `/readyz`
returns `{"status": …}` and nothing else, and `/metrics` is 404 — or, if you set `METRICS_TOKEN`
(16+ characters, a secret), served only to `Authorization: Bearer <token>`. No variable needs to be
set on this service for that. `EXPOSE_API_DIAGNOSTICS=true` re-opens it for a local container and is
refused outside `APP_ENV=local`. `/healthz` stays public by design.

Still true: `APP_ENV=local` is the only value that boots, so `KETO_READ_URL` unset means permissive
authorization. **Set `KETO_READ_URL` and `ORY_API_KEY` on this service before anyone logs in** (§3),
or every authenticated user is authorized for everything.

## 2. Infrastructure the API actually needs

Only two backing services. Kafka and Temporal are **not** required by the `api` entrypoint —
`createKafkaClient` is lazy (`composition.ts:137`) and consumers live in `worker.ts`, which this
deployment does not run.

- **Postgres** — Railway plugin, or an external database. Supplies `DATABASE_URL`.
- **Redis** — Railway plugin. Supplies `REDIS_URL`. Used for rate limiting, idempotency, cache,
  and the worker's single-flight lock. There is **no in-memory fallback**: `REDIS_URL` has no
  default, so a service without it exits at boot with `Invalid runtime configuration`.

**This deployment uses Supabase for Postgres, so there is no Railway Postgres plugin** — but Redis
is still a Railway service to add (New → Database → Redis), whatever the database is. Deploying the
API with neither produced exactly this, on a loop, which is what an unset required variable looks
like:

```
Error: Invalid runtime configuration: DATABASE_URL: Required; REDIS_URL: Required
```

## 3. Environment variables — `runtime-api` service

Railway injects `PORT` itself; `config.ts` coerces it, and `api.ts` binds `API_LISTEN_HOST` (default
`0.0.0.0`, which boots on any host).

**Private networking: set `API_LISTEN_HOST=::` on `runtime-api`.** `runtime-api.railway.internal` resolves to
IPv6 on legacy environments, and a `0.0.0.0` listener refuses those connections. `::` is dual-stack on Linux,
so public IPv4 traffic keeps working. Do this before pointing `RUNTIME_API_URL` at the private URL. The value
must be an IPv4/IPv6 address; anything else is ignored with one warning and the API binds `0.0.0.0`.

| Variable                  | Value                             | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                 | `local`                           | §1 — the only value that boots today                                                                                                                                                                                                                                                                                                                                                                                                               |
| `DATABASE_URL`            | `${{Postgres.DATABASE_URL}}`      | required, no default. **On Supabase** this is that project's connection string instead — its POOLED one (Supabase → Connect → Transaction pooler), with **`?pgbouncer=true` appended**. See below.                                                                                                                                                                                                                                                 |
| `DIRECT_URL`              | `${{Postgres.DATABASE_URL}}`      | required for `preDeployCommand`'s `prisma migrate deploy` — the Prisma CLI validates `directUrl = env("DIRECT_URL")` (`main.prisma`, Phase A.43) on every invocation, even when it isn't the connection actually used. Railway's own Postgres plugin isn't behind a transaction-mode pooler (unlike the Supabase deployment path in the PHASE_A42/A43 reports), so this is the _same_ value as `DATABASE_URL`, not a distinct pooled/direct split. |
| `REDIS_URL`               | `${{Redis.REDIS_URL}}`            | required, no default                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `AUTH_ISSUER_URL`         | any valid URL                     | required unconditionally (`composition.ts:146`) — `JwtVerifier` is constructed at boot but only fetches JWKS when a token is actually verified, which public routes never do                                                                                                                                                                                                                                                                       |
| `AUTH_JWKS_URL`           | any valid URL                     | same                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `TENANT_DEFAULT_ID`       | `tenant-local`                    | must match the seed's `TENANT_ID` (`apps/runtime/src/seed.ts:24`) or the API resolves to an empty tenant                                                                                                                                                                                                                                                                                                                                           |
| `TENANT_MODE`             | `single`                          | leave `single`: `multi` is possible (the T10.5 isolation suites exist) but must not be enabled until the roadmap's remaining multi blockers close (`docs/plans/UNIFIED-ROADMAP.md`)                                                                                                                                                                                                                                                                |
| `PLATFORM_STORE_DOMAIN`   | unset (e.g. `morbeh.store` later) | Plan 1A: new shops get `<slug>.<this>`; unset ⇒ no automatic subdomain                                                                                                                                                                                                                                                                                                                                                                             |
| `DEFAULT_PLAN_KEY`        | unset (e.g. `basic` later)        | Project 1: the licensing plan key new stores start their trial on (needs a published version); unset ⇒ self-serve sign-up is refused                                                                                                                                                                                                                                                                                                               |
| `STOREFRONT_CNAME_TARGET` | unset                             | Plan 1A: the name merchants CNAME a custom domain to; unset ⇒ custom domains cannot be verified                                                                                                                                                                                                                                                                                                                                                    |
| `STOREFRONT_IPV4`         | unset                             | Plan 1A: the storefront's IPv4s for apex custom domains, comma-separated                                                                                                                                                                                                                                                                                                                                                                           |

`AUTH_ISSUER_URL` and `AUTH_JWKS_URL` are the ones to watch: the schema marks them optional
(`config.ts:70`), so a missing one is NOT reported by the `Invalid runtime configuration` error
above — composition throws separately, one boot later, with "Runtime composition requires
AUTH_ISSUER_URL + AUTH_JWKS_URL". Set all of the table's rows at once rather than chasing one error
per deploy.

**On Supabase, `DATABASE_URL` must end in `?pgbouncer=true`.** Supabase's own Prisma guide:
"Make sure to append `pgbouncer=true` to the end of the string to work with Supavisor." Without it
Prisma keeps using server-side prepared statements, which a transaction-mode pooler cannot keep
pinned to one connection, and reads start failing INTERMITTENTLY once connections are reused — the
API passed its readiness probe for hours before producing:

```
Raw query failed. Code: `42P05`. Message: `ERROR: prepared statement "s0" already exists`
```

Set it on **every** service holding a `DATABASE_URL`, API and worker alike. `DIRECT_URL` does NOT
take the flag: session mode supports prepared statements, which is part of why migrations use it.

**On Supabase, `DIRECT_URL` is NOT the same value as `DATABASE_URL`** (unlike the Railway plugin
described in that row), and it is **NOT the direct connection either** — that is the trap. Use
**Supabase → Connect → Session pooler** (the POOLER host on port 5432, username
`postgres.[PROJECT-REF]`).

Why not the direct connection, which is what Supabase recommends for migrations in general: it is
unreachable from Railway. Supabase's own words — "Direct connections are on IPv6, or on IPv4 if the
project has the IPv4 add-on... If your network is IPv4-only and you don't have the add-on, use
session mode instead." A container here reaches `db.[PROJECT-REF].supabase.co:5432` not at all:

```
Error: P1001: Can't reach database server at `db.[PROJECT-REF].supabase.co:5432`
```

Session mode is the right one anyway: it "supports prepared statements" and behaves like a single
session, which is what `prisma migrate deploy` needs and what transaction mode (port 6543, the
`DATABASE_URL` value) cannot give it. So the two variables differ by PORT on the same pooler host:
6543 for the app, 5432 for migrations.

This failure is silent in the one place it matters: the deploy still proceeded and the API came up
healthy with its migrations unapplied, so a green service is NOT evidence that §8.1's migrations
ran. Verify them with the query in §8.6 rather than assuming.

Leave every other variable unset — each optional group (S3, Stripe, KMS, HSM, threat feeds, OTel,
tracking ingest) fails closed if half-configured.

### 3a. `runtime-api` once real login exists (Ory Network)

Replace the placeholder auth values and add the two that turn authorization on. `<ory>` is the Ory
project's base URL, `https://<project-slug>.projects.oryapis.com`:

| Variable          | Value                           | Why                                                                                                                                    |
| ----------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_ISSUER_URL` | `<ory>` — **no trailing slash** | must equal the token's `iss` exactly; Ory's discovery document (`<ory>/.well-known/openid-configuration`) reports it without the slash |
| `AUTH_JWKS_URL`   | `<ory>/.well-known/jwks.json`   | where `JwtVerifier` fetches the signing keys                                                                                           |
| `KETO_READ_URL`   | `<ory>`                         | **turns authorization on** — unset (with `APP_ENV=local`) every authenticated caller is allowed everything                             |
| `ORY_API_KEY`     | the project's `ory_pat_…` key   | Ory Network authenticates permission checks with it; a missing key silently denies everything                                          |

`AUTH_AUDIENCE` stays at its default `morbeh-admin`, which is what `scripts/ops/seed-ory-network.mjs`
registers the dashboard's OAuth2 client with.

### 3b. Product images (Plan 2C-3) — off until the bucket exists

Product pictures are stored in **Supabase Storage** through its S3-compatible API and shown from a
**public-read** bucket (like Shopify's CDN: keys are unique and never overwritten, so a picture is cached
for a year). Until these are set the dashboard's Media card answers "Image storage isn't set up yet."
and nothing is stored. Add them to `runtime-api`; every value comes from the Supabase dashboard
(Storage → New bucket `media`, **Public bucket** on, 8 MB limit, JPEG/PNG/WebP/GIF only; then Storage →
Settings → S3 Connection) and is **never** written in this repository or in chat:

| Variable                | Value                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `S3_ENDPOINT`           | (empty here) the S3 Connection **Endpoint**                                                            |
| `S3_REGION`             | (empty here) the S3 Connection **Region**                                                              |
| `S3_ACCESS_KEY_ID`      | (empty here) an **Access key ID** created under S3 Connection                                          |
| `S3_SECRET_ACCESS_KEY`  | (empty here) its **Secret access key**                                                                 |
| `S3_FORCE_PATH_STYLE`   | `true`                                                                                                 |
| `S3_BUCKET_MEDIA`       | `media`                                                                                                |
| `MEDIA_PUBLIC_BASE_URL` | (empty here) the Endpoint with its tail `/storage/v1/s3` replaced by `/storage/v1/object/public/media` |

Also set `MEDIA_PUBLIC_BASE_URL` (the same value) on the **`admin-web`** service: the dashboard's
Content-Security-Policy allows images from that one origin and no other, and it is read when the image
is built, so redeploy `admin-web` after setting it. The `storefront` has no CSP and does not need it.

## 4. Environment variables — `storefront` service

| Variable                  | Value                                                     | Why                                                                                             |
| ------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `RUNTIME_API_URL`         | the `runtime-api` service's public URL, no trailing slash | where the storefront reads the catalog and cart                                                 |
| `TENANT_DEFAULT_ID`       | `tenant-local`                                            | the one shop served while host routing is off                                                   |
| `STOREFRONT_HOST_ROUTING` | **unset (off)**                                           | Plan 1A: `on` ⇒ the shop is resolved from the `Host` header; off ⇒ `TENANT_DEFAULT_ID` as today |
| `PLATFORM_TENANT_ID`      | unset                                                     | Plan 1A: tenant header for the host-resolve call; defaults to `TENANT_DEFAULT_ID`               |

Turning `STOREFRONT_HOST_ROUTING` on for more than one shop also needs `TENANT_MODE=multi` on the API, which is an owner decision recorded in `docs/plans/BLOCKERS.md`, never set by an agent.

### 4a. Environment variables — `admin-web` service (the merchant dashboard)

Login uses **Ory Network's hosted sign-in page** (the Account Experience, on the Ory project's own
domain), so the dashboard and Ory do not need to share a cookie domain — `up.railway.app` is on the
Public Suffix List and could not share one anyway. `/login` in this app is not used in that mode;
`/consent` is, and it reads the token's `roles` from the identity's `metadata_public`.

Railway injects `PORT=8080`; the image's `ENV PORT=3100` is only a default and Next's standalone
`server.js` reads `PORT`. Point the public domain at **port 8080**. Healthcheck path `/api/healthz`.
No start command. `<ory>` is the Ory project's base URL, no trailing slash.

| Variable                  | Value                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------ |
| `RAILWAY_DOCKERFILE_PATH` | `infrastructure/docker/admin-web.Dockerfile`                                         |
| `APP_ENV`                 | `production`                                                                         |
| `ADMIN_WEB_ORIGIN`        | this service's own public origin, e.g. `https://<name>.up.railway.app`               |
| `AUTH_ISSUER_URL`         | `<ory>` — no trailing slash, same as the API's                                       |
| `AUTH_JWKS_URL`           | `<ory>/.well-known/jwks.json`                                                        |
| `HYDRA_PUBLIC_URL`        | `<ory>`                                                                              |
| `HYDRA_ADMIN_URL`         | `<ory>`                                                                              |
| `KRATOS_PUBLIC_URL`       | `<ory>`                                                                              |
| `AUTH_CLIENT_SECRET`      | the secret chosen when the OAuth2 client was registered                              |
| `ORY_API_KEY`             | the project's `ory_pat_…` key (consent + identity lookup)                            |
| `RUNTIME_API_URL`         | the `runtime-api` service's public URL, no trailing slash                            |
| `TENANT_DEFAULT_ID`       | `tenant-local`                                                                       |
| `MEDIA_PUBLIC_BASE_URL`   | (empty until §3b) the same value as the API's — read at build time for the image CSP |
| `ADMIN_SIGNUP_ENABLED`    | **unset** (off) — see the prerequisites and the launch blocker below                 |

Leave unset: `COOKIE_DOMAIN` (host-only cookies are correct here), `ADMIN_API_TOKEN` (a static
fallback token that would bypass the login), `AUTH_AUDIENCE` and `AUTH_CLIENT_ID` (their defaults
match what the seed script registers). `ADMIN_WEB_ORIGIN` matters: behind Railway's proxy Next
reports the container's own address as the request origin, which put
`redirect_uri=https://localhost:8080/auth/callback` into the authorize request until the origin was
taken from `ADMIN_WEB_ORIGIN` / the forwarded headers (`apps/admin-web/src/lib/public-origin.ts`).

`ADMIN_SIGNUP_ENABLED` (`1`/`true`) shows the public "Open your store" page (`/signup`) and its link on
`/login`. Prerequisites — on the **runtime-api**: `TENANT_MODE=multi`, `AUTH_MODE=native` and
`DEFAULT_PLAN_KEY` (a plan with a published version); on **admin-web**: `AUTH_MODE=native`. Without
them the runtime answers sign-up with 503 and the page only ever shows "not available".
**Launch blocker — do not enable it yet:** sign-up is a server-to-server call from admin-web to the
runtime, and the API has no `trustProxy`, so the sign-up per-IP limit (5 per IP per hour) sees the
admin-web server's address for every visitor — one shared bucket for the whole world. Before
enabling, admin-web must forward the browser's IP in a header the runtime trusts only from admin-web
(and the runtime must key the limit on it).

In the **Ory Console** two settings that earlier local development pointed at `http://localhost:3100`
must be reset: OAuth 2 → URLs → **Login UI**, and Branding → UI URLs → **Login UI**, both back to
the Account Experience default (the project's own `/ui/login`). Then set OAuth 2 → URLs →
**Consent UI** to `https://<admin-web-origin>/consent`. The OAuth2 client, the owner's identity (`kind: staff`,
`roles: ["admin"]`) and the 65 tenant-qualified grants are created in one idempotent run of
`scripts/ops/seed-ory-network.mjs` — see `docs/operations/KETO_TENANT_MIGRATION.md` for why every
grant is read back.

`runtime-api.ts` sends `TENANT_DEFAULT_ID` as the `x-tenant-id` header, so it must match §3.

### 4b. Native staff sign-in (Plan 1B-2) — an alternative to Ory, off by default

With `AUTH_MODE=native` the API checks the staff email and password itself, signs its own ES256 tokens
and publishes its public keys at `/api/v1/public/auth/jwks`. Authorization is a fixed three-role table:
**admin** (everything), **operator** (products, orders, inventory and the other shop data, but not
money, security or settings) and **viewer** (read-only). Ory Keto is not consulted. With `AUTH_MODE`
unset (the default is `ory`) nothing in this section applies and the deployment behaves as before.

The dashboard then shows a plain email/password form at `/login` and stores the token in the same
`morbeh_admin_session` cookie, set by admin-web on its own host, so no shared cookie domain is needed.

| Service   | Variable                   | Value                                                                      |
| --------- | -------------------------- | -------------------------------------------------------------------------- |
| API       | `AUTH_MODE`                | `native`                                                                   |
| API       | `AUTH_SIGNING_KEY`         | secret: base64 PEM, see the generator command below                        |
| API       | `AUTH_ISSUER_URL`          | `https://<api public domain>/`                                             |
| API       | `MFA_TOTP_KEY`             | secret, at least 32 characters                                             |
| API       | `BOOTSTRAP_OWNER_EMAIL`    | the owner's email (one boot only)                                          |
| API       | `BOOTSTRAP_OWNER_PASSWORD` | at least 12 characters (one boot only; **remove after the first sign-in**) |
| admin-web | `AUTH_MODE`                | `native`                                                                   |
| admin-web | `AUTH_ISSUER_URL`          | the same value as the API's                                                |
| admin-web | `AUTH_JWKS_URL`            | `https://<api public domain>/api/v1/public/auth/jwks`                      |
| admin-web | `COOKIE_DOMAIN`            | **unset**                                                                  |

Leave the existing Ory variables (`HYDRA_*`, `KRATOS_*`, `AUTH_CLIENT_SECRET`, `ORY_API_KEY`, and the
API's `KETO_*`) where they are: admin-web still reads some of them at start-up, and the rollback below
needs them. In native mode the API does not require `AUTH_JWKS_URL`, `KETO_*` or `KRATOS_*`.

**Generator commands.** Run them in the API service's Railway Console. They print a secret: paste it
into Railway variables and nowhere else.

```bash
node -e "const c=require('crypto');const k=c.generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({type:'pkcs8',format:'pem'});console.log(Buffer.from(k).toString('base64'))"
```

and for `MFA_TOTP_KEY`:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Notes:

- The token lasts 2 hours (`STAFF_TOKEN_TTL_SECONDS`, 300 to 86400). It cannot be revoked earlier: gap G-88.
- Two-step verification is mandatory for every staff and merchant sign-in (`STAFF_TWO_STEP`, default
  `required`): someone without it is taken to a setup screen at sign-in. It needs `MFA_TOTP_KEY`; the API
  refuses to boot with `required` and no key. Set `STAFF_TWO_STEP=optional` only on purpose.
- Staff sign-in is limited to 10 attempts per 15 minutes per shop and email, on top of the lockout
  after 10 failures. A staff login and a customer login are separate accounts even for the same email.
- TOTP enrollments made before `MFA_TOTP_KEY` was set must be re-enrolled; none are known on the live
  deployment (G-87).

**Rollback:** set `AUTH_MODE=ory` on both services (or delete it). Nothing else changes.

### 4c. Email and password reset (Plan 1C) — off until a key is set

Morbeh's own emails (staff invitations and password reset) go through one sender, which uses
[Resend](https://resend.com) when `RESEND_API_KEY` is set. That is **Morbeh's own account**: it is never
used for a store's customer mail (see 4d). Without the key nothing changes: emails are written to the
log, **recipient and subject only, never the body or any link**.

With the key and `ADMIN_PUBLIC_URL`, native sign-in gains:

- **Forgot password:** "Forgot password?" on the login form emails a link that works **once** and
  expires after **30 minutes**. The page answers the same way whether or not the email has an account.
  Requests are limited to 5 per hour per email, and completions to 10 per 15 minutes per shop.
- **Change password:** "Change password" in the account menu (needs the current password).

| Service | Variable           | Value                                                                  |
| ------- | ------------------ | ---------------------------------------------------------------------- |
| API     | `RESEND_API_KEY`   | secret, from Resend. Paste it straight into Railway; never into a chat |
| API     | `EMAIL_FROM`       | optional; default `Morbeh <onboarding@resend.dev>`                     |
| API     | `ADMIN_PUBLIC_URL` | `https://<admin-web domain>`, used to build the reset link             |

Notes:

- Resend's sandbox sender (`onboarding@resend.dev`) delivers **only to the email address the Resend
  account was created with**. That is enough for the owner's own password reset. Customer mail does
  not use this account at all (4d).
- Only a SHA-256 hash of each reset token is stored; the table is `security.password_reset_tokens`.
  Expired and used rows are never deleted yet (G-90).
- **Deploy the migration first** (or together with the release), from the API Console:
  `cd /app/packages/db && ./node_modules/.bin/prisma migrate deploy`. Expect
  `20261007000000_security_password_reset_tokens`. Without the table, a reset request still answers
  the same way but no link is sent.

**Rollback:** delete `RESEND_API_KEY`. Emails go back to the log; the table stays, unused.

### 4d. Each store's customer email comes from the store's OWN email account (Wave 2b2)

Order, shipping, refund and invoice emails, customer sign-up emails and template test sends are sent
**only** through the merchant's own email account, as `"<Store name>" <the merchant's address>`.
Morbeh's account (`RESEND_API_KEY`, `EMAIL_FROM`) is never used for them, under any fallback: a store
with no connected account sends nothing, its notifications are recorded as failed `EMAIL_NOT_CONNECTED`,
and customer sign-up answers 503 `EMAIL_NOT_CONNECTED`.

The merchant connects their own [Resend](https://resend.com) account in Settings > Notifications >
Email account (an API key from their Resend account, and a From address on a domain **they verified in
their Resend account**). Saving sends a test email to the person saving; the account shows
**Connected** only when that works. The key is write-only (the page shows its last four characters)
and is sealed before it is stored. That needs one secret on the API service:

| Service | Variable                    | Value                                                                              |
| ------- | --------------------------- | ---------------------------------------------------------------------------------- |
| API     | `EMAIL_CREDENTIALS_KEK_REF` | secret, 32+ characters. Separate from the payment and shipping key-encryption keys |

Notes:

- Without it, outside `APP_ENV=local`, saving an email account answers 503 "Not available yet" and no
  customer email is sent. The API refuses to boot outside `local` with the in-memory vault.
- Rotating the value strands the keys sealed under the old one: merchants would have to enter their key
  again. Treat it like the payment key-encryption key.
- SMTP (Gmail / Outlook / Zoho / custom mailbox with an app password) is built but **off by default**:
  Railway only allows outbound SMTP on the Pro plan and above, while the HTTPS API (Resend) works on
  every plan. See `EMAIL_SMTP_ENABLED` below.
- **Deploy the migrations first:** `20261129000000_notification_settings`, then
  `20261130000000_store_email_connections` (creates `notifications.email_connections` and drops the
  empty `notifications.sender_domains`), then `20261201000000_email_connection_smtp` (widens the
  `kind` CHECK to `('resend','smtp')`; nothing else changes).

#### 4d-bis. Partial-quantity fulfilment, `PARTIAL_FULFILLMENT_ENABLED`

| Service | Variable                      | Value                                           |
| ------- | ----------------------------- | ----------------------------------------------- |
| API     | `PARTIAL_FULFILLMENT_ENABLED` | `true` or `false` (default `false`; not secret) |

- Read once at boot: **change it and redeploy `runtime-api`**. Only the exact word `true` (any case)
  enables it; `1`, `on`, `yes` or a typo leave it off. No migration.
- Off (default): the API enforces capacity (a whole-order request that no longer fits answers 409
  `OVER_FULFILLMENT`) and refuses a second quantity-consuming fulfilment (409
  `PARTIAL_FULFILLMENT_DISABLED`).
- Turn it on only after BOTH `runtime-api` and `admin-web` run the release SHA and the previous
  deployments are REMOVED. Rolling back to an old API or web once partial records exist is
  unsupported: set it back to `false` and redeploy instead.

#### 4e. Mailbox (SMTP) accounts, `EMAIL_SMTP_ENABLED`

| Service | Variable             | Value                                           |
| ------- | -------------------- | ----------------------------------------------- |
| API     | `EMAIL_SMTP_ENABLED` | `true` or `false` (default `false`; not secret) |

- Turn it on **only after upgrading Railway to the Pro plan** (Hobby blocks outbound SMTP ports, so a
  mailbox could never connect). It is a plain Variable: change it and redeploy, no migration.
- Off: the Email account page shows the mailbox option as "Needs a server upgrade"; saving one answers
  503 `NOT_CONFIGURED`; a mailbox connection that already exists sends nothing (customer mail is
  recorded `EMAIL_NOT_CONNECTED`). Resend accounts are unaffected.
- On: the API connects out to the merchant's mail server (465 TLS, 587 STARTTLS; certificates are
  verified; the password is only ever sent over an encrypted connection). Private and loopback
  addresses are refused, so a merchant cannot aim it at the platform's own network.
- Gmail needs an **app password** (Google Account > Security > 2-Step Verification on > App
  passwords), never the normal password. Gmail limits a normal account to about 500 emails a day.

**Rollback:** delete `EMAIL_CREDENTIALS_KEK_REF`. Saved accounts stay in the table but can no longer be
opened, so no customer mail is sent until it is set again.

### 4f. Rotating the payment and shipping key-encryption keys (O15)

Until O15, a sealed merchant credential (Paymob keys, Bosta keys and webhook secrets, Morbeh's saved billing
cards) was stored together with the key reference it was sealed under, and with the local crypto backend
that reference **is** the key. So every `PAYMENT_CREDENTIALS_KEK_REF` / `SHIPPING_CREDENTIALS_KEK_REF`
value ever used is in the database and in its backups, and must be treated as leaked. New writes no longer
store it (envelope v2); the old rows still carry it until they are re-sealed, and the **old key values
must be replaced**. Do this once, for each of the two that is set on `runtime-api` (if one is not set at
all, there is nothing to do for it):

1. Generate a NEW random value (PowerShell, 64 characters):
   `$b = New-Object byte[] 48; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)`
2. Keep `PAYMENT_CREDENTIALS_KEK_REF` under its own name: COPY its value into the
   `PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS` variable, then put the new value into
   `PAYMENT_CREDENTIALS_KEK_REF`. Apply/Deploy the change on runtime-api (and worker if it has the
   variable). Same for shipping: `SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS` and
   `SHIPPING_CREDENTIALS_KEK_REF`. Never rename or move the current variable: a `…_PREVIOUS` without its
   current key is ignored.
3. Publish. The API opens old rows with the previous key and, in the background after it starts
   listening, re-seals every stored credential under the new key (one replica does it, under a database
   lock; safe to repeat on every boot while `…_PREVIOUS` is set).
4. Check the runtime-api log for the line `credential reseal: resealed N, skipped N, failed 0`. Only the
   counts are logged. While any row failed, `/readyz` shows a non-critical `credential-reseal` component as
   degraded with the same counts.
5. When it says `failed 0`, **delete** `PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS` and
   `SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS` and publish again. The old values are now useless; do not
   reuse them anywhere.

Notes:

- `…_PREVIOUS` is secret like the key itself, 32+ characters. Without the current value, or when equal to
  it, it is ignored with a boot warning that names only the variables (never values), and no re-seal runs:
  the API still boots, but the rotation has not happened. Fix the variables and redeploy.
- `failed` above 0 means rows that neither key opens (or that kept changing while being re-sealed). They are
  left untouched. Keep `…_PREVIOUS` set, find out why, and redeploy; do not delete it with failures.
- `EMAIL_CREDENTIALS_KEK_REF` needs no rotation for this: email accounts were never stored with their key
  reference.

### 4g. Tracking capture secret (`TRACKING_EDGE_SECRET`) — owner step, optional

The storefront's server sends its tracking events to `runtime-api` (`POST /api/v1/public/tracking/collect`)
signed with a shared secret (HMAC-SHA256 over a timestamp and the body; a request more than 5 minutes old is
refused). Nothing is captured until **the same random value is set on both services**:

1. Generate one value, at least 32 characters (PowerShell):
   `$b = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ($b | ForEach-Object { $_.ToString('x2') }) -join ''`
2. Set it as `TRACKING_EDGE_SECRET` on `runtime-api` **and** on `storefront` (a secret in the secret manager,
   never in git or a chat). Redeploy both.
3. Either side missing it is safe: `runtime-api` answers `503 NOT_CONFIGURED` and the storefront sends
   nothing. Nothing crashes and no page slows down.
   An empty or shorter-than-32-character value is treated the same as an absent one: one warning naming the variable is
   logged at boot, capture stays off, and the service still starts (the same goes for `AD_PLATFORM_CREDENTIALS_KEK_REF`).
   Collect has its own rate limit per shop (`TRACKING_COLLECT_RATE_LIMIT_PER_MINUTE`, default 3000/min, plus 120/min per
   visitor address), separate from the shared public limit that catalog, cart and checkout use, so page views never
   slow shopping down.

Events then travel over whichever transport is configured (`EVENT_TRANSPORT`): under `postgres` the API
appends each one to `platform.outbox` and the worker's relay hands it to the tracking ingest consumer, which
is on by default (`TRACKING_INGEST_ENABLED`; set `off` to stop it) and needs no registry seeding: a store with no ad
platform connected has an empty registry and its events only update the visitor profile. Rotate the secret by setting a new
value on both services in the same deploy window; requests signed with the old one fail with 401 until both
have restarted.

### 4h. Edge capture on the store's own domain (P1) — nothing to configure

With §4g set, the storefront's middleware does the following on every **page navigation** (never on assets,
prefetches, crawlers or staff previews), with no database or network call on a plain page view:

- sets the first-party master cookie `_mb_id` (UUID, 400 days, `Secure`, `SameSite=Lax`, host-only, readable by
  scripts) from the server response, and keeps the latest click id per platform in an HttpOnly `_mb_clk`
  cookie (90 days) and Meta's `_fbc` (derived from `fbclid`);
- reads click ids from the landing URL with their documented aliases (`ScCid`/`sccid`/`sc_click_id`, `gclid`,
  `gbraid`, `wbraid`, `ttclid`, `msclkid`, `twclid`, `li_fat_id`, `epik`) and swaps in the backup parameters
  `mb_gclid`, `mb_fbclid`, `mb_ttclid`, `mb_sccid`, … when a browser stripped the native one;
- for a brand-new visitor or a landing that carries a click id/UTM, sends ONE signed background `visitor_touch`
  event (no vendor receives it; it teaches the visitor's profile). The answer can carry cookies the browser lost
  (Cookie Keeper); they are set on that visitor's next request.

**Client IP.** `X-Forwarded-For` is only believed from the right: `STOREFRONT_TRUSTED_PROXIES` is the number of
proxies in front of the storefront that append to it. Railway's edge is one, so the default `1` (the LAST entry
is the visitor) is right for the normal deployment. Set `2` when a CDN sits in front of Railway, `0` when nothing
appends the header (the address is then simply not recorded). The lead form uses the same rule. Never set it
higher than the real chain: a value that is too high selects a value the visitor typed.

### 4i. Collect-time enrichment and excluded addresses (P1-D8 / D9) — one optional file

Nothing to configure for the common case. On every collected event the runtime adds the browser / OS / device
parsed from the user agent, a bot score (0–100; at 50 or more an ordinary page event is recorded but **not** sent to
the ad platforms — a real order or lead is never held back), the AI assistant a visit came from (ChatGPT,
Perplexity, Gemini, Copilot, Claude, …) and a per-store cookieless visitor id (last-resort identity only; it never
overrides a cookie or a customer). The bot score never looks at the IP address, because one Egyptian mobile carrier
address is shared by thousands of real shoppers.

- **Country (optional).** Put a MaxMind-format country database (`GeoLite2-Country.mmdb` from a free MaxMind
  account, or DB-IP Lite) on the runtime API's disk and set `TRACKING_GEO_DB_PATH` to its path. The file is read
  once at boot; nothing is downloaded at runtime. Unset, missing or corrupt ⇒ country detection is simply off (one
  warning in the log). Keep the vendor's licence / attribution terms.
- **Excluded addresses.** `tracking.blocked_ips` (migration `20261207000000_tracking_blocked_ips` — deploy it
  BEFORE the release that reads it) holds the addresses a merchant asked to ignore, managed through the admin API
  `GET/POST /tracking/blocked-ips`, `POST /tracking/blocked-ips/exclude-this-device`, `DELETE
/tracking/blocked-ips/:id` (admin level). It is manual only, never blocks an order or a lead, and an unreadable
  list blocks nothing. The same migration adds a lookup index on the cookieless id.

### 4j. Environment variables — `platform-admin` service (the Morbeh team dashboard)

The separate staff app provides read-only overview, merchant search and Merchant 360. It uses the
runtime's native staff login, so the runtime needs `AUTH_MODE=native` (§4b). Its host-only session
cookie is `morbeh_platform_session`; it does not read cookie-domain settings. Under
`TENANT_MODE=single` it shows "multi-store mode is off". Changing that mode is an owner decision,
not an agent step. This service has not been deployed.

Railway injects `PORT=8080`; the image's `ENV PORT=3300` is a default. Point the domain at port
8080, set Healthcheck Path to `/api/healthz`, and leave the start command empty. The JSON file is
only a record; set the Dockerfile path on the service as described above.

| Variable                   | Value                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `APP_ENV`                  | `production` on this app; runtime constraints remain as in §1                       |
| `PLATFORM_ADMIN_TENANT_ID` | the API's `TENANT_DEFAULT_ID` (platform tenant); required, no production default    |
| `PLATFORM_ADMIN_ORIGIN`    | this service's public origin, e.g. `https://<name>.up.railway.app`                  |
| `AUTH_ISSUER_URL`          | the API's exact issuer, including its trailing slash                                |
| `AUTH_JWKS_URL`            | `https://<api public domain>/api/v1/public/auth/jwks`                               |
| `AUTH_AUDIENCE`            | unset (default `morbeh-admin`) or the API's value                                   |
| `RUNTIME_API_URL`          | runtime API URL without a trailing slash; private networking works as for admin-web |

Platform staff password reset and invitation pages are not in PA-1: the API's single
`ADMIN_PUBLIC_URL` points to admin-web. Bootstrap the first platform admin on the API (§4b); invite
further platform staff via admin-web signed in to the platform tenant, accept there, then sign in to
this app. Platform-specific flows are a PA-3 follow-up.

## 5. Deploy order

1. Create the Postgres and Redis plugins first.
2. Deploy `runtime-api`. Its `preDeployCommand` runs `prisma migrate deploy` (32 migrations,
   `packages/db/prisma/schema/migrations/`). Confirm `/healthz` returns 200 and `/readyz` reports
   both the `postgres` and `redis` probes healthy.
3. **Seed once, manually** — this is deliberately _not_ in `preDeployCommand`, because the seed
   creates a brand/category/products by slug and would fail on the second deploy:

   ```
   cd /app/packages/db && pnpm exec prisma db seed
   ```

   Seeds 3 products, 1 category, 1 collection, published prices, and 100 units of stock each.

4. Verify all five public reads directly before touching the storefront. Each must return flat DTOs
   — if any response contains `props` or `_domainEvents`, the mapping boundary (§6b) has regressed:

   ```
   for p in products categories collections prices inventory; do
     curl -sS -H 'x-tenant-id: tenant-local' "https://<runtime-api-url>/api/v1/public/$p"
   done
   ```

5. Set `RUNTIME_API_URL` on `storefront` and redeploy.

## 6. Two blockers found while preparing this deploy — both now fixed

Neither would have surfaced until the storefront was pointed at a live API, and both are closed in
`apps/admin/src/http/public-catalog-routes.ts` with a regression suite in
`public-catalog-routes.test.ts`.

**a. `/public/collections` did not exist.** `apps/storefront/src/lib/runtime-api.ts:91` had been
calling it since Phase 8.1; `publicCatalogRoutes` defined only four routes. `fetchList` swallows the
404, so the Collections card rendered fallback text permanently. The route is now wired through
`admin.publicReads.collections` — a public _read_ only; Collection still has no guarded write route
anywhere, so Sprint 7.0 §13 stays deferred.

**b. The public routes serialized raw domain aggregates.** Every `list()` use case returns
`Paginated<TAggregate>`. `Entity` holds `props`/`_id` as `protected`, which TypeScript erases at
runtime, so Fastify's `JSON.stringify` wrote the aggregate's internals to anonymous callers.
Verified output before the fix:

```json
{
  "items": [
    {
      "props": {
        "name": "Featured Toys",
        "slug": { "props": { "value": "featured-toys" } },
        "status": "draft",
        "productIds": [],
        "deleted": false
      },
      "_id": { "props": "01J..." },
      "_domainEvents": { "events": [{ "eventId": "evt-1", "eventName": "collection.created" }] },
      "_version": 0
    }
  ]
}
```

That leaked the unpublished domain-event stream, the optimistic-lock version, and the soft-delete
flag on an unauthenticated endpoint — and buried every real field under `props`, so the storefront's
`product.variants[0]` would have thrown and 500-ed the home page on first contact with live data.
Each route now projects through an explicit, primitive-only DTO. `cost` (merchant margin) and
`reservations` (other customers' in-flight carts) are deliberately withheld.

## 7. CLI

`@railway/cli` v5.30.4 is installed globally. `railway login` opens a browser and must be run
interactively — from your own terminal, not from an agent session:

```bash
railway login
```

Then, from the repo root:

```bash
railway link
```

`railway up` deploys the linked service; `railway variables --set 'KEY=value'` sets env vars;
`railway run <cmd>` executes a one-off command (use it for the manual seed in §5.3) with the
service's environment injected.

## 8. The worker — the asynchronous half

Everything above runs the **API only**. The platform also writes every business event (an order
paid, a product created, a subscription entering grace) to the `platform.outbox` table in the same
transaction as the change, and a **worker** delivers those rows to the consumers that act on them.
Without a worker none of that happens: the rows accumulate in the outbox and nothing reads them.
Concretely, these do not run today:

| Consumer (topic)                                                                        | What it does                                                              |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `payments.payment_intent.captured.v1`                                                   | marks the order paid; Finance posts the fee entry                         |
| `payments.payment_intent.refunded.v1`                                                   | Finance posts the contra entry                                            |
| `orders.order.paid.v1` (four consumers)                                                 | ledger entry, loyalty points, customer profile, confirmation notification |
| `licensing.subscription.*` (three dunning events)                                       | opens the dunning notification record                                     |
| `platform.usage.recorded.v1`                                                            | counts usage into Licensing's usage counters (G-79)                       |
| `identity.user.*`, `identity.membership.created`                                        | principal provisioning — only if `SECURITY_PRINCIPAL_PROVISIONING` is on  |
| `tracking.event.captured.v1`                                                            | tracking ingest — on by default; skipped if `TRACKING_INGEST_ENABLED=off` |
| `orders.order.created/placed/cancelled`, `fulfillment.order.delivered/returned` (`.v1`) | server Purchase / Delivered / Cancelled tracking events (same switch)     |

The worker can get the rows to its consumers in one of two ways, chosen by `EVENT_TRANSPORT`:

| `EVENT_TRANSPORT` | Services to add         | What carries the events                                        |
| ----------------- | ----------------------- | -------------------------------------------------------------- |
| `postgres`        | `worker`                | the worker reads the outbox and calls the consumers in-process |
| `kafka` (default) | `redpanda` and `worker` | the worker publishes to Redpanda and consumes from it          |

**Use `postgres` unless there is a reason not to** — §8.2. It runs the same consumers with the same
idempotency and the same dead-letter rows, and needs no broker. The reason is cost, in Railway's
own numbers (pricing page, read 2026-09-30): the Trial plan caps a service at 1 GB RAM and a volume
at 0.5 GB, and usage is billed at $10 per GB of RAM per month. Redpanda here needs `--memory=3G`
plus headroom and a volume (§8.3), so it cannot run on Trial at all and costs roughly $30 a month
or more on Hobby before the worker and API are counted. What `postgres` gives up is listed in §8.7;
none of it matters until there is more than one worker's worth of events.

Do the steps in order: §8.1, then §8.2 **or** §8.3–8.4, then §8.5 and §8.6.

### 8.1 First: the migrations — they apply on the next `runtime-api` deploy

`runtime-api.railway.json`'s `preDeployCommand` runs `prisma migrate deploy` against whatever
`DATABASE_URL` points at. The owner reports this deployment's database is **Supabase**, while §2
and §3 above still describe the Railway Postgres plugin — whichever `DATABASE_URL` is set is the
database that gets migrated, so confirm it before deploying. The next `runtime-api` deploy of a
branch that contains pending migrations APPLIES them. Seven are pending today (created, never
applied): `20260923000000_wp13_merchant_payments`, `20260924000000_wp14_platform_plans`,
`20260924010000_open_payment_provider_registry`, `20260924020000_billing_payment_methods`,
`20260927000000_billing_payment_methods_invoice_ref`, `20260928000000_billing_coupons`,
`20260930000000_outbox_delivery_attempts`. The last one adds the two columns the `postgres`
transport keeps its retry state in; a worker started before it is applied fails on its first poll.

Apply them **deliberately, before the worker's first start** — the worker's consumers read tables
these migrations change. Check which branch Railway deploys `runtime-api` from before merging
anything into it, so this happens when you decide and not as a side effect of a merge.

### 8.2 The worker WITHOUT a broker (`EVENT_TRANSPORT=postgres`)

Create a service from this repo with the variable
`RAILWAY_DOCKERFILE_PATH=infrastructure/docker/runtime.Dockerfile` — the same image as `runtime-api`
(see the top of this file). What makes it a worker is **one field**:

**Settings → Deploy → start command:**

```
sh -c "cd /app/apps/runtime && node --import tsx src/worker.ts"
```

Both halves of that are required, and each was learned from a failed deploy.

**Why `cd`:** the image sets `WORKDIR /app/apps/runtime`, but a start command typed into the
dashboard runs from `/app` — where neither `src/worker.ts` nor the `tsx` loader resolves, since
pnpm links a package's dependencies under that package, not at the workspace root:

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'tsx' imported from /app/
```

**Why `sh -c`:** Railway runs the start command in exec form, not through a shell, so `cd` — a
shell builtin, not a program — is not found at all:

```
The executable `cd` could not be found.
```

That is also why `worker.railway.json`'s `startCommand` is the bare `node …` form: a config file
is read before the image's `WORKDIR` is left behind, and needs neither wrapper.

Set it, and check it after the deploy. Without it the service runs the image default — the API —
and reports itself healthy while consuming nothing; `api listening` in its log instead of
`worker started` is that failure, and it is the one this section gets wrong most often. Do not use
the **Config-as-code** field for this: a service created after 2026-08-28 cannot opt in (see the top
of this file), so `worker.railway.json` is reference text here, not something Railway will read.

Nothing else from that file is needed under this transport: its pre-deploy step provisions Kafka
topics, and there is no broker. For a health check, set the service's Healthcheck Path to `/healthz`.

Variables: the **ten** below — not a copy of everything `runtime-api` has. Each optional group
(S3, Stripe, KMS, HSM, tracking) fails closed when half-configured, so a bulk copy of the API's
environment is a boot failure waiting to happen rather than a shortcut.

| Variable               | Value                  | Why                                                         |
| ---------------------- | ---------------------- | ----------------------------------------------------------- |
| `APP_ENV`              | `local`                | §1 — the only value that boots                              |
| `TENANT_MODE`          | `single`               | never `multi` — the worker refuses it (G-64)                |
| `TENANT_DEFAULT_ID`    | `tenant-local`         | matches the seed                                            |
| `AUTH_ISSUER_URL`      | any valid URL          | composition throws without it, and the error names BOTH     |
| `AUTH_JWKS_URL`        | any valid URL          | the other half of that pair                                 |
| `DATABASE_URL`         | the API's value (§3)   | Supabase transaction pooler, port 6543                      |
| `DIRECT_URL`           | the API's value (§3)   | Supabase SESSION pooler, port 5432                          |
| `REDIS_URL`            | `${{Redis.REDIS_URL}}` | the delivery loop's single-flight lock                      |
| `EVENT_TRANSPORT`      | `postgres`             | deliver from the outbox in-process; start no Kafka consumer |
| `OUTBOX_RELAY_ENABLED` | `true`                 | required with `postgres`, or the config refuses to load     |

`KAFKA_BROKERS` is not needed. `REDIS_URL` still is: the delivery loop takes a Redis lock so two
workers never drain the outbox at once. **Never set `TENANT_MODE=multi`**. Tracking ingest is on by default (`TRACKING_INGEST_ENABLED`, no registry
seeding needed — Tracking P2-D2) and works under this
transport (`runtime-api` appends events to the outbox; see §4g).

How it behaves (`apps/runtime/src/outbox-delivery-runtime.ts`): every `OUTBOX_RELAY_INTERVAL_MS`
(2 s) the worker takes the pending rows that are due, oldest first, and hands each to every consumer
registered for its topic. A row is marked `published` once all of them have effected it. If one
fails, the row stays `pending` with `attempts` raised and `available_at` set, and is retried on the
same schedule Kafka mode uses — 5 s, 30 s, 2 min, 10 min, 1 h — without holding up the rows behind
it. After the last retry each consumer still failing gets a `platform.dead_letters` row and the
outbox row is marked `published`. A row on a topic no consumer subscribes to is marked `published`
at once.

What was verified and what was not: the delivery loop, the retry schedule and the dead-letter path
are covered by tests that run a real producer's outbox row through the real consumer runtime with
no broker. **It has not been run against a real database or on Railway**; the first deploy is that
test. If the worker logs `outbox delivery failed` on every pass, the message names the cause.

Skip §8.3 and §8.4.

### 8.3 Alternative: the `redpanda` service

Create an empty service from the Docker image **`redpandadata/redpanda:v24.2.7`** (the version the
compose stack pins) and name it exactly `redpanda`: the name is its private DNS name,
`redpanda.railway.internal` (Railway: services are reachable at `SERVICE_NAME.railway.internal`).

- **Volume:** mount one at `/var/lib/redpanda/data`, or every restart loses every topic and message.
- **Start command:** the compose flags (`infrastructure/docker/docker-compose.yml`, `redpanda`
  service), with the addresses changed for Railway's private network and no external listener —
  and written as `rpk redpanda start`, not compose's `redpanda start`. Railway's start command
  "overrides the image's `ENTRYPOINT` in exec form"; compose's `redpanda start` works only through
  that entrypoint, while `rpk redpanda start` is the command Redpanda documents on its own:

  ```
  rpk redpanda start --smp=1 --memory=3G --overprovisioned
    --kafka-addr=internal://0.0.0.0:9092
    --advertise-kafka-addr=internal://redpanda.railway.internal:9092
    --rpc-addr=0.0.0.0:33145
    --advertise-rpc-addr=redpanda.railway.internal:33145
  ```

- **Memory:** `--memory=3G` is not arbitrary. Redpanda reserves ~4 MiB per partition
  (`topic_memory_per_partition`, recorded live in the compose file's comment), and the platform
  needs 430 topics, which is 430 partitions at the Railway default of 1 each, about 1.7 GiB before
  any data. Give the service more RAM than `--memory`: Redpanda needs headroom beyond its own
  allocation.
- **Do NOT copy compose's `--mode=dev-container`** unless losing events is acceptable. Redpanda's
  own documentation says development mode "Bypasses `fsync` … which results in unrealistically
  fast clusters and may result in data loss." An event the relay has marked published and Redpanda
  then loses is gone for good — ledger postings included.
- **Not verified — check these first if the service will not start or the worker cannot connect:**
  - **Three of the start flags.** Redpanda's `rpk redpanda start` page documents `--kafka-addr`,
    `--advertise-kafka-addr`, `--rpc-addr`, `--advertise-rpc-addr` and `--mode`. `--smp`, `--memory`
    and `--overprovisioned` are not in that page's flag table: they are Seastar options that compose
    passes the same way, understood to be forwarded by `rpk`. Not run. If the service rejects one,
    that is the cause.
  - **Volume permissions.** Railway: "Docker images that run as a non-root UID by default will have
    permissions issues when performing operations within an attached volume", fixed by setting
    `RAILWAY_RUN_UID=0` on the service (Railway docs, volumes). The Redpanda image is understood to
    run as a non-root user; that was not confirmed from Redpanda's docs. If Redpanda cannot write
    `/var/lib/redpanda/data`, set `RAILWAY_RUN_UID=0`.
  - Railway environments created **after 16 Oct 2025** resolve private DNS to IPv4 **and** IPv6;
    **older ("legacy") environments resolve to IPv6 only** (Railway docs, private networking, "how
    it works"). `0.0.0.0` listens on IPv4 only, so in a legacy environment Redpanda must listen on
    IPv6 instead. The exact Redpanda address syntax for that was not verified.
  - Whether Redpanda without `--mode` (fsync on) starts cleanly in a Railway container without its
    host tuners. `--overprovisioned` is set for exactly that reason.
  - The file-descriptor ceiling. The compose stack hit "Refusing to create 6 partitions as total
    partition count 210 would exceed FD limit 204" until it raised `ulimits.nofile`. If topic
    creation fails with `INVALID_PARTITIONS … hardware constraints`, this is the likely cause.

### 8.4 The `worker` service on Kafka

Create a service from this repo, and **set its start command** (Settings → Deploy) to
`node --import tsx src/worker.ts` — see the top of this file for why the config-as-code path field
cannot be used on a service created after 2026-08-28. It builds the same image as `runtime-api` and
differs only in what it runs:

- **Pre-deploy:** `provision-topics.ts` creates every topic the platform needs, from the one
  inventory in `apps/runtime/src/kafka-topics/topic-inventory.ts`. It is idempotent, logs each
  created or failed topic, and **exits non-zero if any topic could not be created**, which on
  Railway blocks the deploy. Railway: "If your command fails, it will not be retried and the
  deployment will not proceed"; pre-deploy commands "execute within your private network and have
  access to your application's environment variables."
- **Start:** `node --import tsx src/worker.ts`; health on `/healthz`.

Variables: **everything `runtime-api` has** (§3: `APP_ENV`, `DATABASE_URL`, `DIRECT_URL`,
`REDIS_URL`, and the rest), plus:

| Variable                         | Value                            | Why                                                 |
| -------------------------------- | -------------------------------- | --------------------------------------------------- |
| `KAFKA_BROKERS`                  | `redpanda.railway.internal:9092` | the private address from §8.3                       |
| `OUTBOX_RELAY_ENABLED`           | `true`                           | the worker relays the outbox — **read §8.5 first**  |
| `KAFKA_TOPIC_PARTITIONS`         | `1`                              | a consumed topic's partitions (others always get 1) |
| `KAFKA_TOPIC_REPLICATION_FACTOR` | `1`                              | one broker                                          |

**Never set `TENANT_MODE=multi`.** Whether the worker boots under `APP_ENV=local` was **not
verified**: it has not been started against a real broker.

### 8.5 Decide about the backlog BEFORE the worker's first start

This applies to **both** transports. The worker delivers **every** `pending` row in
`platform.outbox`, oldest first — including every row written since the relay was switched off (`docs/operations/CLOUD_RUNBOOK.md` §3.3 counted 94
then). The consumers in the table above then act on events that may be weeks old: ledger postings,
loyalty points, notifications. Look first (read-only):

```sql
SELECT topic, count(*) FROM platform.outbox WHERE status = 'pending' GROUP BY topic ORDER BY 2 DESC;
```

Then choose. **Replay:** start the worker as is. **Skip:** mark the backlog published before the
first start, so it is never delivered:

```sql
UPDATE platform.outbox SET status = 'published', published_at = now() WHERE status = 'pending';
```

Skipping cannot be undone in effect: those events will never reach a consumer. Nothing in this repo
makes this choice for you.

### 8.6 Verify

1. The worker's pre-deploy log ends with `topic provisioning skipped` (`postgres`), or with
   `topic provisioning finished` and `failed: 0` (`kafka`).
2. The worker's `/healthz` returns 200, and its log has `worker started` with the `transport` you
   chose.
3. Create a product, then read the `PRODUCT` usage counter
   (`GET /api/v1/usage-counters?tenantRef=<tenant>&resource=PRODUCT` as an authenticated admin,
   with the same `x-tenant-id` header as the §5 checks). It should read
   **1**: the first time G-79's metering runs outside a test.

### 8.7 Known limits

Under `EVENT_TRANSPORT=postgres`:

- **The outbox table is the only copy.** There is no topic to replay from and no `.dlq` topic; a
  dead-lettered message exists only as its `platform.dead_letters` row (which keeps the original
  bytes and headers, but not the stack trace the broker copy would carry).
- **One row at a time.** Delivery is sequential and single-flight across workers, so a second
  worker adds availability, not throughput. If a pass outlives the 60 s lock, a second worker may
  deliver the same rows; the consumers' inbox (`platform.inbox_processed_events`) absorbs that.
- **A consumer added later does not see earlier events** — rows on a topic with no subscriber are
  marked `published` immediately.
- **Tracking ingest takes events from `runtime-api` only.** The standalone `apps/collector` publishes to a
  broker and is not part of this deployment; the storefront-signed route (§4g) is.
- **Tracking deliveries are retried durably.** A vendor call that fails transiently is retried by the
  worker (every `TRACKING_RETRY_SWEEP_INTERVAL_MS`, 1 min) with growing delays — 1 min, 5 min, 30 min, 2 h,
  6 h, 12 h, then daily — until the vendor's own window closes (GA4 72 h; Meta, TikTok, Snap 7 days minus
  1 h), then the delivery is dead-lettered with its reason. The retry state lives in
  `tracking.delivery_retries` (migration `20261205000000_tracking_delivery_retry`).
- **Visitor profiles and privacy retention.** With tracking ingest on, the worker keeps a profile per visitor
  (`tracking.tracking_profiles`, migration `20261206000000_tracking_profiles` — deploy it BEFORE the release that
  reads it): hashes of email / phone / names, click ids with their capture time, browser ids, the last IP / user
  agent / page. It completes later server events (a Purchase days after the click) with what earlier events of
  the same visitor left, and applies each platform's click-id window. The worker's retention pass (every
  `TRACKING_RETENTION_INTERVAL_MS`, 6 h) deletes an anonymous profile 400 days after it was last seen and removes
  the IP and user agent from event records older than 90 days; a customer's profile is erased with the customer.
  It runs in the worker, so it does not need the scheduler.
- **Nothing prunes the outbox unless the scheduler runs.** Delivered rows are deleted after
  `OUTBOX_RETENTION_DAYS` by `apps/runtime/src/scheduler.ts`, which this guide does not deploy.
- **Switching to `kafka` later** needs no data change: the two columns are ignored by the Kafka
  relay. Rows waiting on a retry at that moment are published to the broker immediately.

Under `EVENT_TRANSPORT=kafka`:

- **A type emitted outside its context's list still stalls the relay.** The inventory is exactly as
  complete as each context's `*_PUBLISHED_EVENTS` list. Licensing, Finance and Media are pinned to
  what their translators emit; the other contexts' lists are hand-kept (G-80). The symptom is the
  worker logging `outbox relay failed` on every pass while `pending` rows stop draining. Find the
  oldest pending row's `topic` in `platform.outbox`, add that type to its context's list, then
  redeploy the worker so its pre-deploy provisions it.
- **No SASL/TLS.** `createKafkaClient` (`packages/kafka/src/index.ts`) passes only `clientId`,
  `brokers` and `logLevel`. That is fine inside Railway's private network and not enough for a
  managed broker on the internet (Confluent, Redpanda Cloud); using one needs a code change first.
- **The compose stack is separate.** It provisions from `infrastructure/docker/redpanda/topics.manifest`,
  generated from the same inventory (`pnpm --filter @platform/runtime run topics:manifest`).

# Infra contract — Task 9 (terra): Dockerfile, Railway, README, decisions, gaps

> Binding appendix to `../2026-12-07-platform-admin-pa1.md` (OD-14, OD-15, §7). Verified against the tree on `morbeh/platform-admin` @ `1cf80f9c`.
> This task changes no application code. Neither `turbo prune` nor `pnpm deploy` is used anywhere in this repo's Dockerfiles: the pattern is
> _install the workspace → `pnpm --filter <app> build` → copy Next's `standalone` output_ (identical in `web.Dockerfile` and `admin-web.Dockerfile`); this app follows it.

## I.1 `infrastructure/docker/platform-admin.Dockerfile` (NEW)

Model: `infrastructure/docker/admin-web.Dockerfile` (62 lines). Base `FROM node:22-alpine AS base` (`:10`), deps stage copies `package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc` + the app's `package.json` + `packages/` (`:18-20`),
`pnpm install --frozen-lockfile` (`:25`, no cache mount — Railway's builder rejects it, `railway-config.test.ts:118-131`), builder `pnpm --filter admin-web build` (`:44`), runner copies `.next/standalone` and `.next/static` (`:52-53`),
runs `node apps/admin-web/server.js` (`:62`) as user `nextjs`. The standalone server lands at `apps/<app>/server.js` because `next.config.ts` sets `outputFileTracingRoot` to the monorepo root (`next.config.ts:68`).
Differences: package `admin-web` → `platform-admin`, port `3100` → `3300`, **no `MEDIA_PUBLIC_BASE_URL` build ARG** (`:37-42` — the platform CSP reads no env, C7.2), comments reworded.

```dockerfile
# syntax=docker/dockerfile:1
# Production-ready, multi-stage image for platform-admin (Next.js standalone) — the Morbeh team's
# dashboard (PA-1). The same pattern as admin-web.Dockerfile and web.Dockerfile; only the package
# filter and the port differ (3300, apps/platform-admin/package.json's "dev"/"start" scripts).
# next.config.ts sets output:"standalone" — this Dockerfile is what uses that output.
# Build context is the monorepo root.

# ── Base ──────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable
WORKDIR /app

# ── Dependencies ──────────────────────────────────────────────────────────────
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/platform-admin/package.json ./apps/platform-admin/package.json
COPY packages ./packages
# No `--mount=type=cache` here. Railway's builder rejects a cache mount whose id lacks its own
# per-service prefix, and that prefix is the service's id — which would tie this file to one
# Railway service. A plain install costs some build time and works on every builder.
RUN pnpm install --frozen-lockfile

# ── Dev (hot reload) ──────────────────────────────────────────────────────────
FROM deps AS dev
ENV NODE_ENV=development
COPY . .
EXPOSE 3300
CMD ["pnpm", "--filter", "platform-admin", "dev"]

# ── Builder ───────────────────────────────────────────────────────────────────
FROM deps AS builder
ENV NODE_ENV=production
COPY . .
RUN pnpm --filter platform-admin build

# ── Runner (production) ────────────────────────────────────────────────────────
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3300
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nextjs
WORKDIR /app
COPY --from=builder --chown=nextjs:nodejs /app/apps/platform-admin/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/platform-admin/.next/static ./apps/platform-admin/.next/static
USER nextjs
EXPOSE 3300
# /api/healthz is the only route that answers 200 with no session and no runtime call (middleware.ts lists
# it public), so this HEALTHCHECK never depends on the auth backend being up. Railway ignores an image
# HEALTHCHECK and uses the service's Healthcheck Path instead; on Railway PORT is injected as 8080.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:3300/api/healthz || exit 1
CMD ["node", "apps/platform-admin/server.js"]
```

Constraints the file must keep (they are what `railway-config.test.ts` and the Railway README rely on): exactly one line `^ENV PORT=3300$`; the line `^CMD ["node", "apps/platform-admin/server.js"]$`; **no** `--port`/`-p`/`--hostname` in any `CMD`;
**no** `RUN --mount=type=cache` (regex `^RUN\s+--mount=type=cache`, test `:129`); file name ends in `.Dockerfile`. The workspace has no `public/` directory in this app (the icon is `src/app/icon.svg`), so no `COPY …/public` line (admin-web has none either).
Prerequisite owned by Opus: `pnpm-lock.yaml` already contains the `apps/platform-admin` importer — `--frozen-lockfile` fails otherwise. No `docker build` is run locally (no Docker, and `next build` is not run on this Windows host); CI is the check.

## I.2 `infrastructure/railway/platform-admin.railway.json` (NEW; "record only" — real setup is dashboard variables, README `:30-34`)

Model: `admin-web.railway.json` (14 lines, shown below).

```json
{
  "$schema": "https://railway.com/railway.schema.json",
  "build": {
    "builder": "DOCKERFILE",
    "dockerfilePath": "infrastructure/docker/platform-admin.Dockerfile"
  },
  "deploy": {
    "startCommand": "node apps/platform-admin/server.js",
    "healthcheckPath": "/api/healthz",
    "healthcheckTimeout": 120,
    "restartPolicyType": "ON_FAILURE",
    "restartPolicyMaxRetries": 5
  }
}
```

There is no root `railway.json` and none may be added (`railway-config.test.ts:97-101` asserts `existsSync(<root>/railway.json) === false`).

## I.3 What `apps/runtime/src/railway-config.test.ts` asserts (package `@platform/runtime`) and how the new files pass

Baseline measured today: `13 tests passed` (this file) — together with `tenant-mode-guard.test.ts` (16) the command prints `Test Files 2 passed (2) · Tests 29 passed (29)`.

| Lines      | Assertion                                                                                                                                                                                | Effect of the new files                                                                                                                                |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `:31-36`   | runtime image `WORKDIR /app/apps/runtime`                                                                                                                                                | none                                                                                                                                                   |
| `:38-72`   | worker/runtime-api configs                                                                                                                                                               | none                                                                                                                                                   |
| `:97-101`  | no root `railway.json`/`railway.toml`                                                                                                                                                    | must stay absent                                                                                                                                       |
| `:118-131` | every `*.Dockerfile` in `infrastructure/docker` has no `RUN --mount=type=cache`; the directory listing must contain `runtime`, `web`, `admin-web` (`expect.arrayContaining`, `:125-127`) | **the new Dockerfile is scanned automatically** → must contain none (it does not)                                                                      |
| `:133-152` | storefront/admin-web CMD lines and `dockerfilePath`                                                                                                                                      | none (no parallel assertion exists for the new app)                                                                                                    |
| `:154-165` | `ENV PORT=3100` and the README table row `\| \`admin-web\` +\| \`infrastructure\/docker\/admin-web\.Dockerfile\` `                                                                       | none; **the admin-web README row must stay intact** while the new row is added next to it (prettier re-pads the table; the regex tolerates `+` spaces) |

### Recommended addition (needs Opus's approval: it edits a runtime test not listed in T9's file list — Q13): append after line 166

```ts
describe("platform-admin — the Morbeh team dashboard image (PA-1)", () => {
  const config = railway("platform-admin.railway.json");
  const dockerfile = readFileSync(
    join(ROOT, "infrastructure/docker/platform-admin.Dockerfile"),
    "utf8",
  );

  it("builds its own image whose default is the platform-admin server", () => {
    expect(config.build.builder).toBe("DOCKERFILE");
    expect(config.build.dockerfilePath).toBe("infrastructure/docker/platform-admin.Dockerfile");
    expect(existsSync(join(ROOT, config.build.dockerfilePath))).toBe(true);
    expect(dockerfile).toMatch(/^CMD \["node", "apps\/platform-admin\/server\.js"\]$/m);
    expect(config.deploy.startCommand).toBe("node apps/platform-admin/server.js");
    expect(config.deploy.healthcheckPath).toBe("/api/healthz");
  });

  it("lets Railway choose the port: the image default is 3300 and nothing pins it", () => {
    expect(dockerfile).toMatch(/^ENV PORT=3300$/m);
    expect(dockerfile).not.toMatch(/^CMD .*(--port|-p |--hostname)/m);
  });

  it("is listed in the Railway README service table", () => {
    const readme = readFileSync(join(ROOT, "infrastructure/railway/README.md"), "utf8");
    expect(readme).toMatch(
      /\| `platform-admin` +\| `infrastructure\/docker\/platform-admin\.Dockerfile` /,
    );
  });
});
```

With it: `railway-config.test.ts` = 16 tests. Without it the file still passes unchanged (13).

## I.4 `infrastructure/railway/README.md` edits (911 lines)

1. **Service table** (`:10-15`): add one row after line 15 (the `admin-web` row). Run `prettier --write` on the file afterwards (the table is prettier-padded; the new first column is wider):
   ```md
   | `platform-admin` | `infrastructure/docker/platform-admin.Dockerfile` | none — the image default is the Morbeh team dashboard server |
   ```
2. **New section `### 4j`** inserted at line 536 (after §4i's last bullet, before `## 5. Deploy order` at `:537`), same style as §4a (`:239-262`):

```md
### 4j. Environment variables — `platform-admin` service (the Morbeh team dashboard)

A separate app on its own domain for Morbeh staff (`apps/platform-admin`, PA-1: platform counts, merchants list, read-only Merchant 360). It signs in staff of the **platform tenant** with
the runtime's native staff login — so the API must run `AUTH_MODE=native` (§4b) — and refuses any other tenant's token. Its session cookie is `morbeh_platform_session`, host-only, set on its own host:
leave every cookie-domain setting alone, the app reads none. Until the API runs `TENANT_MODE=multi` (an owner decision, `docs/plans/BLOCKERS.md`; never set by an agent) the app signs in and then says "multi-store mode is off".

Railway injects `PORT=8080`; the image's `ENV PORT=3300` is only a default and Next's standalone `server.js` reads `PORT`. Point the public domain at **port 8080**. Healthcheck path `/api/healthz`. No start command.

| Variable                   | Value                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------- |
| `RAILWAY_DOCKERFILE_PATH`  | `infrastructure/docker/platform-admin.Dockerfile`                                                 |
| `APP_ENV`                  | `production`                                                                                      |
| `PLATFORM_ADMIN_TENANT_ID` | the API's `TENANT_DEFAULT_ID` (the platform tenant); required, no production default              |
| `PLATFORM_ADMIN_ORIGIN`    | this service's own public origin, e.g. `https://<name>.up.railway.app`                            |
| `AUTH_ISSUER_URL`          | the same value as the API's (trailing slash included: `iss` is compared exactly)                  |
| `AUTH_JWKS_URL`            | `https://<api public domain>/api/v1/public/auth/jwks`                                             |
| `AUTH_AUDIENCE`            | unset (default `morbeh-admin`) or the API's value                                                 |
| `RUNTIME_API_URL`          | the `runtime-api` service's URL, no trailing slash (private networking works, as for `admin-web`) |

Not in PA-1: password reset and invitation emails for platform staff (the API's single `ADMIN_PUBLIC_URL` points at `admin-web`). Create the first platform admin with `BOOTSTRAP_OWNER_*` on the
API (§4b); further platform staff are invited from `admin-web` while signed in to the platform tenant, accept at `admin-web`, then sign in at this app. Recorded for PA-3.
```

Every variable in that table is in `.env.example` after Task 6, and `check-env-docs` ties the code to it. 3. Do NOT touch §3b `MEDIA_PUBLIC_BASE_URL` text (`:224-226`, admin-web only) or §4b's table.

## I.5 `docs/DECISIONS.md` — next free D-number: **D-073**

Evidence: last heading `### D-072` at `:488`, file is 498 lines; no commit on any branch ever added a `### D-073` (`git log --all -S"### D-073" -- docs/DECISIONS.md` → empty). `docs/archive/phase-a28-stash-review/*` cites D-077…D-082 for stash content that is NOT on `main` (Q12): if that stash is ever recovered its numbers collide; D-073 itself is free everywhere.
Append at the end of the file (after line 498), same bullet style as D-072:

```md
### D-073 — Platform reads are strict-pinned routes on the existing API; the Morbeh team's dashboard is a separate native-auth app (PA-1, WP-15 T15.1/T15.2 first slice)

- **Decision.** Cross-merchant reads for the Morbeh team are new `/platform/*` routes on the existing admin API, every one wrapped by `platformOnlyStrict` and requiring `platform:read`: in `TENANT_MODE=single` it refuses with 503 `PLATFORM_MODE_OFF` (unlike `platformOperatorOnly`, which passes everything through in single mode), for any tenant other than the platform tenant it refuses with 403, and it refuses before the handler reads anything. A registry test fails if any `/platform/` route is not produced by the wrapper. The fabricated `POST /platform/kpis` route (constant `mrr: 0`, `merchantHealthScore: 100`) is removed from the HTTP surface. No operator database role, no operator connection and no GUC escape hatch (ADR-0014 8a–8e stay future work).
- **Facts, not estimates.** Per-merchant figures come from ONE cross-context read module (`apps/admin/src/infrastructure/cross-context/platform-merchant-facts-query.ts`): parameterised SQL in `runReadScoped`, a `"tenant_id" = $1` predicate on every alias. Each fact is `{ status: "ok", value } | { status: "unavailable", reason }`; one failed fact never fails the page and the UI says "not available", never `0`. Orders are counted from the order-number counter and labelled "orders placed (all time, includes cancelled)". No customer rows, order rows, order totals or staff emails other than the owner's are exposed.
- **The app.** `apps/platform-admin` is a separate Next.js app (port 3300, own domain), native-auth and staff-only: it signs in through `POST /api/v1/public/auth/staff/login` with `x-tenant-id = PLATFORM_ADMIN_TENANT_ID` and never calls a merchant route. Middleware and `readSession()` accept only a verified token with `kind: staff`, `tenant_id` equal to the platform tenant and role `admin`; a native token cannot tell platform staff from a merchant owner any other way. Its API client is an app-local adapted copy (no `ADMIN_API_TOKEN` fallback); `.dependency-cruiser.cjs` forbids app-to-app imports in both directions.
- **Reason.** The platform scope already exists in the tenancy service and the platform tenant is the deployment tenant; a new DB role needs owner sign-off and a migration. Per-call tenant-scoped reads give correct isolation today, are testable, and fail closed.
- **Trade-offs / not done.** (a) RLS is inert on the application path (ADR-0014 point 6): isolation is the explicit `tenant_id` predicates plus the tests, and the where-guard checks the tenant is named, not that it is right. (b) One tenant-scoped read per merchant per fact: fine for a staff page, wrong for cross-merchant aggregates (PA-2 needs indexes or the operator role). (c) Tokens carry only `admin|operator|viewer`: platform roles (support/finance) need a backend claim (PA-3). (d) Password reset and invitations for platform staff link to admin-web (`ADMIN_PUBLIC_URL` is one URL). (e) `services/platform-console` stays untouched until PA-2. (f) No migration.
```

## I.6 `docs/KNOWN_GAPS.md` — next free G-number: **G-149**

Evidence: highest id in the file is `G-148` (row at `:128`; the file is 128 lines; the same row is `docs/architecture/23-platform-gap-register.md:206`). No `G-149…G-159` anywhere in `docs/**/*.md` or on the three sibling branches.
`KNOWN_GAPS.md`'s header (`:3-5`) says "update BOTH on any change" — so add the same three rows to the master ledger after `:206`. Rows are two-cell like `:117-128`; append after line 128:

```md
| G-149 | **G-149 — OPEN 2026-12-07 (PA-1, Medium): The Morbeh team's dashboard has one platform role.** Staff of the platform tenant whose token maps to `admin` may use it, read-only; there is no platform viewer/support/finance role (the native token carries only `admin`, `operator`, `viewer`), no suspend/reactivate/cancel, no support impersonation (target tenant, written reason, approval, end, audit) and no audit viewer. Home: WP-15 T15.3–T15.5, release PA-3. |
| G-150 | **G-150 — OPEN 2026-12-07 (PA-1, Medium): The platform dashboard shows no money.** Plan, subscription state, invoices, card on file, contracted MRR and collected revenue per currency, and order value per merchant are not shown (they need the billing reads and, for cross-merchant sums, indexes or the operator role). Nothing is estimated in the meantime: absent figures read "not available". Home: release PA-2 (see also G-56). |
| G-151 | **G-151 — PARTIAL 2026-12-07 (PA-1, Low): The fabricated platform KPI route is gone; its read-model stub is not.** `POST /platform/kpis` (constant `mrr: 0`, `merchantHealthScore: 100`) was removed from the HTTP surface and its admin controller wiring; `services/platform-console` (135 lines, Morbeh F-18) is untouched and unused until PA-2 retires it. |
```

Do not renumber or touch G-56 (`:44`). Also add one sentence under Known-gap status in WP-15 doc (I.7).

## I.7 Other docs T9 edits

| File                                                 | Edit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/plans/phase-7/WP-15-platform-control-plane.md` | `:47` and `:54` (the T15.1 / T15.2 checkboxes): leave unticked, add a sub-line each: `Status 2026-12-07: PARTIAL — PA-1 shipped the read-only slice (… plan 2026-12-07-platform-admin-pa1.md); remaining: billing reads (PA-2), RBAC / suspend / impersonation (PA-3).` Also `:114`: the trap text says `pnpm arch` will not catch an `apps/*` → `apps/*` import and cites "eight existing named rules" — replace with "`pnpm arch` catches it for this app: `platform-admin-no-other-apps` and `apps-no-platform-admin` (`.dependency-cruiser.cjs`), beside the nine existing named rules". |
| `docs/plans/README.md`                               | package-name table (`:128-136`): add `\| \`apps/platform-admin\` \| \`platform-admin\` \|`after the`apps/admin-web` row (`:130`); run prettier on the file.                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Not edited (owner-gated): `.github/CODEOWNERS`, `docs/ui/BRAND_LOCK.md`, `AGENTS.md`. Not added: k8s/Caddy manifests, `.claude/launch.json`, e2e, `scripts/ops/production-check.mjs` (admin-web's env contract; Q16), a build workflow job (none exists for admin-web either).

## I.8 T9 commands (also in `../matrix-app.md`)

See matrix T9: prettier on every touched `.md`/`.json`, `node scripts/ops/check-env-docs.mjs` (unchanged result from T6), the runtime `railway-config` + `tenant-mode-guard` test files, `git diff --cached --stat` showing only the T9 files.

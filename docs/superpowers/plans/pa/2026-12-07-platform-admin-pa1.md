# PA-1 — Morbeh platform admin: merchants list + Merchant 360 (read-only) — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans.
> Steps use checkbox (`- [ ]`) syntax.

`OPUS: AGREED (2026-12-07) · Sol: AGREED by verbatim adoption of its round-2 binding text (plan-review-2.md R2-1; pa/amendments-2.md)`

> **ملخص للمالك (بالعربي):** لوحة جديدة منفصلة لفريق مربح (`apps/platform-admin`) على دومين خاص بيها. الجزء الأول
> (PA-1) **للعرض بس**: صفحة رئيسية فيها عدد المتاجر حسب الحالة (شغّال / موقوف / ملغي) وأحدث المتاجر، وقايمة كل
> المتاجر بالبحث (بالاسم أو الرابط أو إيميل صاحب المتجر) والفلترة بالحالة، وصفحة لكل متجر فيها: بياناته، صاحبه،
> الدومينات، العملة والمنطقة الزمنية، عدد الموظفين وآخر دخول، عدد الطلبات وآخر طلب، عدد المنتجات والعملاء، وسائل الدفع
> وشركات الشحن المفعّلة، الثيم منشور ولا لأ، وخطوات تجهيز المتجر. **أي رقم مش متاح يبان "غير متاح" مش صفر.** مفيش
> بيانات عملاء أو طلبات تفصيلية. الاشتراكات والفلوس في PA-2، وصلاحيات فريق مربح والدخول كتاجر والإيقاف في PA-3.
> **مفيش migration في PA-1.** اللوحة بتشتغل بس لما المنصة تكون في وضع "متاجر متعددة"؛ غير كده بتقول ده بوضوح.

**Goal:** a separate Next.js app for the Morbeh team, signed in as staff of the platform tenant, that lists every
merchant (tenant) with search and status filter, shows platform counts, and shows a read-only Merchant 360 of
store-level facts, every one either real or explicitly unavailable.

**Spec sources:** `docs/plans/phase-7/WP-15-platform-control-plane.md` (T15.1, T15.2 first slice),
`docs/plans/PLATFORM-MASTER-PLAN.md` §1 row "Platform admin" + Phase 1 item 15, owner instructions 2026-12-07
(separate app; order list+360 → subscriptions/figures → RBAC/impersonation; no estimated numbers).
**Facts:** `pa/survey-backend/*`, `pa/survey-data/*`, `pa/survey-app/*` (file:line evidence; the `zz-*` files and
their correction sections win over earlier `qNN` files).
**Contracts appendix:** `pa/contracts.md` · **Verification matrix:** `pa/verification-matrix.md` (both binding; a
task's text + its appendix entries are one spec).

---

## Amendments preamble (round 1, binding)

- **Precedence (round 2):** `**Amendments round 2 (binding)**` > `**Amendments round 1 (binding)**` > everything below.
- **Precedence:** a task's `**Amendments round 1 (binding)**` block wins over every other text of that task, over its
  contracts entries (`contracts.md` §R included) and over its matrix rows. Below that the existing order holds (§R >
  appendix files > original task text).
- **Source:** `pa/plan-review-1.md` (Sol, round 1, 6 MAJOR + 2 MINOR, all accepted; triage appended to that file) plus
  one Opus finding O1. Each item is tagged `Plan review 1, finding N`.
- **Cross-task facts fixed by round 1:**
  - Merchant ids are compared and bound in ONE canonical form: the lowercase UUID. Upper-case input is accepted by
    `isMerchantId` and then lowercased; it is never "repaired" if invalid (finding 2; T3, T4).
  - A corrupt order counter is never reported as zero (finding 3; T3, T8).
  - `apps/runtime/src/railway-config.test.ts` has **16** tests after T9 (13 before). Every matrix line that names 13
    for a post-T9 run means 16 (finding 7).
  - The local where-guard evidence is ONLY the exported scanner (G-SCAN):
    `node -e "import('./scripts/dev/check-prisma-tenant-where.mjs').then(async m=>console.log(JSON.stringify(await m.scanPrismaTenantWhere(process.cwd()))))"`
    printing `{"violations":[],"stale":[],"open":[]}`. `packages/db/src/prisma-tenant-where.guard.test.ts` is NOT run
    locally (it fails on Windows with `SyntaxError` at line 27); Linux CI runs it (finding 7).

## 0. Programme map (WP-15 → three releases)

| Part                 | Scope                                                                                                                                                                                                                                                      | Migration        | Status     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ---------- |
| **PA-1** (this plan) | App + platform sign-in; strict platform-only route family; overview counts; merchants list/search; Merchant 360 store facts                                                                                                                                | none             | planning   |
| PA-2                 | Billing reads: plan, subscription state (trial rule), invoices, card on file per merchant; platform counts by subscription state; contracted MRR **per currency**; collected revenue per currency; order value per merchant (labelled); needed indexes     | likely (indexes) | later plan |
| PA-3                 | Platform RBAC (support / finance / admin, claim the merchant roles cannot hold); suspend/reactivate with reason + actor; support impersonation (target tenant, written reason, approval, end, short TTL, actor claim, audit on every action); audit viewer | yes              | later plan |

Out of all parts until the data exists: churn, retention, LTV, MRR movements, margin/profitability, health score,
failed-webhook and error counts, usage other than products (KNOWN_GAPS G-56; survey-data `zz` (b)).

## 1. Opus decisions (binding)

- **OD-1 Backend access = operator-pinned routes over per-call reads** (survey-backend `zz` Option 1). No new DB role,
  no operator connection (ADR-0014 8a–8e stay future; they need owner sign-off). No GUC escape hatch.
- **OD-2 One strict pin for every new `/platform/*` route:** `platformOnlyStrict(routes, platformTenantId)` answers
  503 with flat body code `PLATFORM_MODE_OFF` (returned response, `contracts.md` §R OQ-1), when `platformTenantId` is `undefined` (TENANT_MODE=single) — unlike
  today's `platformOperatorOnly`, which passes everything through in single mode — and with 403 `AuthorizationError`
  when `context.tenantId !== platformTenantId`. The refusal happens before the handler reads anything. Exact
  error construction and status mapping: `contracts.md` §C1.
- **OD-3 A route registry test** walks the composed route list and fails if any route whose path starts with
  `/platform/` is not produced by `platformOnlyStrict` (marker defined in §C1). The fabricated `POST /platform/kpis`
  route (constant `mrr:0`, `merchantHealthScore:100`; survey-data q01/`zz` row "health score") is **removed from the
  HTTP surface** together with its admin controller wiring; `services/platform-console` itself is left untouched in
  PA-1 (retired in PA-2). Its two assertions in `merchant-onboarding-isolation.e2e.test.ts:329-330` are replaced by
  the new strict-pin tests.
- **OD-4 Who may use PA-1:** staff of the platform tenant whose token maps to `admin` (`*:*`). Every PA-1 route
  requires the new permission `platform:read`. No merchant role table entry grants it explicitly (merchant `admin`
  passes the permission through `*:*` and is stopped by the strict pin — tested). Platform viewer/support roles are
  PA-3. The app's middleware requires role `admin` on every page.
- **OD-5 Privacy:** PA-1 reads only store-level facts and counts. No customer rows, no order rows, no order totals,
  no staff emails other than the owner's. The Merchant 360 shows the owner email (account holder) only.
- **OD-6 Facts are typed `Fact<T>`** (`{ status: "ok", value }` | `{ status: "unavailable", reason }`, §C3). One failed
  fact never fails the page; the route answers 200 with that fact `unavailable` + `reason: "read_failed"` and logs
  the error with the merchant id. A null "last sign-in" or "last order" is `ok` with `value: null` and the UI says
  "unknown" / "no orders yet" respectively (§C3 table spells which null means what).
- **OD-7 Per-merchant facts come from ONE cross-context read module**
  `apps/admin/src/infrastructure/cross-context/platform-merchant-facts-query.ts`: parameterized raw SQL, executed in
  `runReadScoped(prisma, merchantId, …)`, a `"tenant_id" = $1` predicate on every table alias, no string-built SQL
  from user input (merchant id is a bound param, validated as the tenant id format first). It does not reuse 6
  service controllers (each has its own guard and caller-tenant assumptions). The orders count reads
  `orders.order_number_counters.last_number - (FIRST_ORDER_NUMBER - 1)` (0 when no row), labelled "orders placed
  (all time, includes cancelled)". Exact SQL statements, aliases and output mapping: §C4.
- **OD-8 Merchant list/search lives in `services/tenancy`** (platform scope; guard-clean because every Prisma `where`
  carries the platform `tenantId`). New optional params on a NEW repository method (`search`), not on the existing
  `list` (whose consumers keep today's order). Search = case-insensitive `contains` on `name` or `slug`, or exact
  normalized owner email via `staff_directory`. Sort newest first by `createdAt`, tiebreak `id`. Cursor + total
  per status. `createdAt` is added to the tenant DTO of the NEW routes only (existing `toTenantDto` and its consumers
  unchanged). §C2.
- **OD-9 Setup progress is computed in the backend** (pure function in `apps/admin/src/application/platform/setup-progress.ts`,
  §C5) from the facts, mirroring admin-web's `buildSetupSteps` rules (product ≥1, shipping zone ≥1, enabled payment
  method ≥1, verified custom domain, first order; theme step `unknown`). admin-web is not changed and not imported.
- **OD-10 The app is native-auth, staff-only.** Sign-in reuses `POST /api/v1/public/auth/staff/login` (+ verify and
  setup routes) with `x-tenant-id = PLATFORM_ADMIN_TENANT_ID`; it never calls the merchant login or sign-up routes.
  Session cookie `morbeh_platform_session`, host-only, same flags as admin-web. Middleware AND `readSession()` both
  require: valid JWT (same issuer/audience/JWKS as admin-web), `kind === "staff"`, `tenant_id ===
PLATFORM_ADMIN_TENANT_ID`, role `admin`. Anything else → cookie cleared, `/login?error=not_platform`. No password
  reset or invitation pages in PA-1 (runtime `ADMIN_PUBLIC_URL` points at admin-web; recorded as a PA-3 item).
- **OD-11 No `TENANT_DEFAULT_ID` literal anywhere in `apps/platform-admin`** (runtime `tenant-mode-guard.test.ts`
  diffs every reference). The app reads `PLATFORM_ADMIN_TENANT_ID`; `.env.example` documents that it must equal the
  runtime's `TENANT_DEFAULT_ID`.
- **OD-12 App-local API client, no shared package in PA-1.** `apps/platform-admin/src/lib/api/client.ts` is an adapted
  copy of admin-web's server client: reads only (`getPlatformApi`), Bearer from the platform session, **no
  `ADMIN_API_TOKEN` fallback**, present-but-invalid cookie ⇒ no request, and `ApiResult` carries optional `status` and
  `code` parsed from the error envelope so pages can show the mode-off state (§C6). The discriminant stays admin-web's
  `outcome`; "`{ ok:false, status, code }`" anywhere in this plan means `{ outcome: "error", status, code }`. Extracting a
  `packages/runtime-client` is a later follow-up; admin-web is not touched.
- **OD-13 Brand:** the app uses the locked brand exactly like admin-web: `globals.css`, `icon.svg`, `brand-mark.tsx` and
  the three lock tests (`icon.test.ts`, `brand-fonts.test.ts`, `brand-mark.test.tsx`) are copied byte-identical;
  `layout.tsx` keeps the asserted font imports and `h1` rule (only `metadata.title` and the dropped
  `ibm-plex-sans-arabic` imports differ). `.github/CODEOWNERS` and `docs/ui/BRAND_LOCK.md` are NOT edited (owner-gated;
  listed as an owner ask at release).
- **OD-14 Ports and names:** package name `platform-admin`, dev/start port **3300** (3200 is the collector). Railway:
  new service from `infrastructure/docker/platform-admin.Dockerfile`, health `/api/healthz`. Production wiring is an
  owner step at release (§7).
- **OD-15 Dependency direction:** `.dependency-cruiser.cjs` gains rule `platform-admin-no-other-apps` (forbid
  `^apps/platform-admin/` → `^apps/(?!platform-admin/)`) and its reverse `apps-no-platform-admin`. `apps/platform-admin`
  contains no Prisma calls.
- **OD-16 No migration in PA-1.** Queries use existing indexes: tenancy tables are small (platform scope);
  per-merchant facts are tenant-prefixed lookups/counts (§C4 lists the index each uses). If a task finds it needs a
  column or index: STOP and report.

## 2. Global constraints (every task)

### Git

- Branch `morbeh/platform-admin` (worktree `C:/Users/Abdo/Projects/lumo-platform-main-main`). No force-push, no
  `--no-verify`, no `git stash`, no `git add -A`/`git add .`/`git add -N`. Stage only your files; check
  `git diff --cached --stat` before every commit. Commit subject lowercase, lines ≤ 100 chars, trailer
  `Co-Authored-By: <implementing model> <noreply@…>` (the brief names it).
- Never stage `.claude/worktrees/` or `docs/superpowers/plans/pa/` (Opus commits plan docs).
- Never touch `MAX_WARNINGS`, CODEOWNERS, `docs/ui/BRAND_LOCK.md`, admin-web brand-lock files or their tests.

### Database

- Never connect to any database. Never set `TENANT_MODE=multi` in any env file, manifest or CI job.
- No migration (OD-16). Raw SQL only inside `platform-merchant-facts-query.ts`, with the rules of OD-7.
- New Prisma calls must name the tenant in `where` (they will: tenancy platform scope). Run the where-guard through
  its exported scanner (command in the matrix; the CLI is silent on Windows).

### Security

- Every `/platform/*` route goes through `platformOnlyStrict` and requires `platform:read`. Route tests use
  `RoleTableAccessControl` with separate tokens: platform admin, platform viewer, merchant admin (another tenant),
  merchant viewer; plus a forged `x-tenant-id: <platform>` header on a merchant token (must stay 403).
- Merchant id params are validated by the same schema the tenancy routes use for `:tenantId` (§C2) before any read.
- Test fixtures use low-entropy ids `00000000-0000-4000-8000-00000000000N`; no random-looking constants.

### App rules (platform-admin)

- Runtime calls only from server code (server components, route handlers). A `"use client"` file imports from
  `@/lib/api/*` with `import type` only; shared values live in client-safe modules named per task.
- Both message files (`en.ts`, `ar.ts`) get every key; `lib/i18n.test.ts` parity passes; logical RTL classes only
  (`ms-`, `me-`, `ps-`, `pe-`, `start-`, `end-`); every merchant/store name and domain inside `<bdi dir="auto">`.
- Unreachable API → error state with "Try again"; code `PLATFORM_MODE_OFF` → the mode-off panel; never sample data.
- Numbers via the app's `formatNumber`, dates in the viewer's locale with the timezone shown (`Africa/Cairo` default
  for platform staff is NOT assumed: dates render in UTC with "UTC" suffix in PA-1).
- No async function without `await` (write `Promise.resolve(...)` instead). Zero new eslint warnings in touched files
  (report before/after counts). Opus runs the lint-cap script.

### Commands

Every command block begins with `export pnpm_config_verify_deps_before_run=false` and runs from the worktree root with
`node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs` (written `PNPM` below only inside
this sentence; the matrix spells every command in full). Dependencies are linked by Opus before Task 5; implementers
never run install.

---

## 3. Tasks

Implementers: T1 terra · T2 sonnet · T3 terra · T4 sonnet · **T5 sonnet** (UI scaffold; override: UI-only) ·
**T6 terra** (auth/security; override) · T7 sonnet (UI) · T8 sonnet (UI) · T9 terra (docs + infra).
Order: T1 → T2 → T3 → T4 (backend, serial: shared `admin-routes.ts`/`composition.ts`) ; T5 may start after T1
(disjoint files) ; T6 after T5 ; T7 after T2 + T6 ; T8 after T4 + T7 ; T9 last.

### Task 1 — strict platform pin, `/platform` registry, remove fabricated KPI route (terra)

**Files:** `apps/admin/src/http/platform-only.ts` (new), `apps/admin/src/http/platform-only.test.ts` (new),
`apps/admin/src/http/platform-routes.registry.test.ts` (new), `apps/admin/src/http/admin-routes.ts`,
`apps/admin/src/http/platform-console-routes.ts` (delete), `apps/admin/src/interfaces/platform-console.admin-controller.ts`
(delete), `apps/admin/src/composition.ts` (remove the controller field + wiring), every test/import that referenced
them (list in §C1), `apps/admin/src/http/merchant-onboarding-isolation.e2e.test.ts` (replace lines 329-330).

- [ ] Write failing tests (§C1 test table): single mode (platform id undefined) → 503 code `PLATFORM_MODE_OFF`,
      handler not called; merchant tenant → 403, handler not called; platform tenant → handler result passed
      through; marker present on every wrapped route; registry test: a fake extra `/platform/x` route without the
      wrapper makes it fail (self-test), the real composed list passes; `POST /platform/kpis` → 404.
- [ ] Implement `platformOnlyStrict` + marker; mount point in `admin-routes.ts`: a `platformRoutes(admin, options)`
      group (empty in T1 except nothing — T2/T4 add routes) wrapped once with the strict pin using the same
      `platformTenantId` source as `options.tenancyPinnedTo` (§C1 names the exact option and its wiring from
      `server.ts`).
- [ ] Remove the KPI route + controller + composition field; fix every consumer listed in §C1.
- [ ] Run the T1 commands of the matrix; commit.

**Do not:** change `platformOperatorOnly` or `pinRoutesToTenant` behaviour; touch `services/platform-console`.

### Task 2 — merchant search + platform overview counts (sonnet)

**Files:** `services/tenancy/src/domain/repositories.ts`, `services/tenancy/src/infrastructure/prisma-repositories.ts`,
`services/tenancy/src/infrastructure/in-memory-repositories.ts`, `services/tenancy/src/application/search-merchants.use-case.ts`
(new) + test, `services/tenancy/src/application/merchant-overview.use-case.ts` (new) + test,
`services/tenancy/src/interfaces/tenancy.controller.ts`, `services/tenancy/src/index.ts`,
`apps/admin/src/interfaces/tenancy.admin-controller.ts` (or the file §C2 names), `apps/admin/src/http/platform-merchants-routes.ts`
(new) + `platform-merchants-routes.test.ts` (new), `apps/admin/src/http/admin-routes.ts` (add to `platformRoutes`).

Routes (both `platform:read`, strict-pinned): `GET /platform/merchants?q&status&after&limit` →
`PlatformMerchantPage` ; `GET /platform/overview` → `PlatformOverview` (counts by status + total + newest 5). Shapes,
validation (limit 1..100 default 25; `status` ∈ active|suspended|cancelled; `q` trimmed, NFC, max 200 code points,
empty ⇒ absent; email detection rule), cursor encoding and error codes: §C2.

- [ ] Failing tests first: repository (in-memory twin + recording Prisma client asserting exact `where`/`orderBy`/
      `take`/cursor args, per §C2; `createFakePrisma` is NOT used for search), use cases, routes (permissions matrix
      from §2 Security, 503 in single mode, validation 422s, cursor round-trip page1→page2 same total, email search
      exact match, name search case-insensitive incl. Arabic name, `q` absent keeps newest-first order).
- [ ] Implement; existing `ListTenants`/`GET /tenants` behaviour and tests unchanged (named consumers in §C2).
- [ ] Run T2 commands; commit.

**Amendments round 1 (binding)**

- **Plan review 1, finding 1 — owner email is read owner-only at the database.** Replace §C2.2b's body. Keep the
  signature `ownerEmailsOf(shopIds: readonly string[], tx?: unknown): Promise<ReadonlyMap<string, string>>`.
  - Empty input → return an empty `Map` with **zero** client calls.
  - Otherwise dedupe `shopIds` (first occurrence order) and, for each id, run exactly one
    `client.staffDirectoryEntry.findFirst({ where: { tenantId, shopRef: id }, orderBy: [{ createdAt: "asc" }, { email: "asc" }], select: { email: true } })`
    inside the same `readScoped(this.deps.prisma, tenantId, tx, …)` helper, `tenantId = this.deps.tenantId`
    (platform scope). Run the per-shop reads with `Promise.all`; set `owners.set(id, row.email)` only for non-null rows.
  - `staffDirectoryEntry.findMany` is never called by this method.
  - Recording-client tests (new cases in the T2 Prisma recording test):
    - `["S1","S2","S1"]` → exactly two `findFirst` calls, args deep-equal to the shape above for `S1` then `S2`.
    - The recording client throws if `staffDirectoryEntry.findMany` is called; the test passes.
    - `select` deep-equals `{ email: true }`.
    - `[]` → zero calls and an empty map.
    - A shop with no row is absent from the map.
  - In-memory twin (`InMemoryStaffDirectoryRepository.ownerEmailsOf`): choose per shop the entry with the smallest
    `(createdAt, email)`, NOT insertion order. Test: two entries for one shop with the SAME `createdAt`, inserted
    `"b@x.test"` first then `"a@x.test"` → owner `"a@x.test"`; and different `createdAt` → the earlier one wins
    whatever its email.
  - The §R OQ-4 label rule (earliest account = "account holder") is unchanged.

- **Plan review 1, finding 6 — the overview population is created through real sign-up with distinct addresses.**
  - New test helper `signUpFixtureStore(app: FastifyInstance, input: { storeName: string; email: string; remoteAddress: string }): Promise<Store>`
    in the new file `apps/admin/src/http/testing/platform-signup-fixture.ts` (T2 owns it). It sends the same request
    as `publicSignupPost` in `multi-tenant-signup.ts` (method, URL, headers, payload with `PASSWORD`, `country: "EG"`,
    `siteType: "store"`) plus `remoteAddress: input.remoteAddress` in `app.inject`, requires status 201 and returns
    the same `Store` shape as `signUpStoreOf` (import the `Store` type and constants from `multi-tenant-signup.ts`;
    do NOT edit that file).
  - Helper self-test (`platform-signup-fixture.test.ts`, one fresh `bootMultiTenant` boot): six stores with
    addresses `10.0.0.1`…`10.0.0.6` and emails `owner1@shop.test`…`owner6@shop.test` → six 201s; then a seventh
    request from `10.0.0.1` with a new email → **429**. This proves the real limiter is in force and keyed by address.
  - P10 (replaces the C2.7 row): its OWN fresh boot; seven stores via `signUpFixtureStore` (`10.0.0.1`…`10.0.0.7`,
    `owner1@shop.test`…`owner7@shop.test`, names `Shop 1`…`Shop 7`). Expected `GET /platform/overview`:
    `total === 7`, active count `7`, suspended `0`, cancelled `0`, `newest.length === 5`, every `newest[i].id` is one
    of the seven signed-up tenant ids, and `newest` ids equal (same order) the ids of
    `GET /platform/merchants?limit=5` items.
  - Do not change production throttling, do not use an AllowAll access control, do not reuse one boot across scenarios
    that need independent populations.

- **Plan review 1, finding 8 — real-database wildcard and owner-selection assertions.**
  - Extend `services/tenancy/src/infrastructure/prisma-repositories.integration.test.ts` (it stays gated by its
    existing `DATABASE_URL_TEST` guard) with a new `describe("platform merchant search", …)` that creates, under one
    run-unique platform tenant id, tenant rows named `50% off`, `50 off`, `a_b`, `axb`, `back\slash`, `backslash`
    (slugs unique per run) and asserts:
    - `search({ text: "50%" })` → names exactly `["50% off"]`;
    - `search({ text: "a_b" })` → exactly `["a_b"]`;
    - `search({ text: "back\\slash" })` (the JS string with one backslash) → exactly `["back\slash"]`;
    - owner selection: two staff-directory rows for one shop with `createdAt` 2026-01-01 and 2026-01-02 → the
      2026-01-01 row's email; two rows with the same `createdAt` → the smaller email.
  - Escaping stays in the Prisma adapter only; the in-memory search receives and matches the original text.
  - The gated test is the arbiter for §R OQ-9: if it shows the installed Prisma already escapes wildcards (double
    escaping makes the literal tests fail), remove the manual escape, keep the tests unchanged, and report it. Never
    weaken an assertion.
  - Matrix T2 expectations change: that file's skipped test count is `2 + N` (N = the new `it`s, at least 4); report N.
    Opus confirms in the CI db-integration log that the file executed `2 + N` tests before T2 acceptance.

**Amendments round 2 (binding)**

- **Plan review 2, R2-1 (adopted verbatim from Sol) — replaces the round-1 "Helper self-test" bullet of finding 6.**
  The helper signature, the no-edit rule for `multi-tenant-signup.ts` and P10 stay as written in round 1.
  - Helper self-test (`apps/admin/src/http/testing/platform-signup-fixture.test.ts`): use one fresh `bootMultiTenant` boot with `accessControl: new RoleTableAccessControl()` and call `await seedBasicPlan(licensing)` before signup. Create six stores through `signUpFixtureStore`, with distinct names, emails `owner1@shop.test`…`owner6@shop.test` and addresses `10.0.0.1`…`10.0.0.6`; all six calls must succeed with the helper's 201/token assertions. Then create four more stores through the same helper, using fresh names and emails `owner7@shop.test`…`owner10@shop.test`, all from `10.0.0.1`; these calls must also succeed. Finally send one direct `app.inject` signup request with the same method, URL, headers and valid payload shape as the helper, but a fresh name/email `owner11@shop.test` and `remoteAddress: "10.0.0.1"`; assert status **429**. Do not use the 201-only helper for this refused request. This last request is the sixth signup attempt from that address. Do not change either production limit, substitute AllowAll access control, edit `multi-tenant-signup.ts`, or share this boot with P10. Close the app in cleanup.
  - T2 additionally runs `export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/http/testing/platform-signup-fixture.test.ts --maxWorkers=1 --minWorkers=1 --no-file-parallelism`. The named file must pass with no failed/skipped tests and exit 0; report its test count. This supplements, not replaces, the other T2 matrix commands.

- **Plan review 2, confirmed-fix note 2 — canonical id inside the profile use case.** `GetMerchantProfile`
  (`contracts-backend/c2.md` near line 275) calls `ownerEmailsOf([row.id])` with the stored row id, not the request
  spelling.

### Task 3 — per-merchant facts query (terra)

**Files:** `apps/admin/src/infrastructure/cross-context/platform-merchant-facts-query.ts` (new),
`…/platform-merchant-facts-query.test.ts` (new, recording `TransactionClient`),
`…/platform-merchant-facts-query.integration.test.ts` (new, `DATABASE_URL_TEST`-gated, two tenants),
`apps/admin/src/application/platform/merchant-facts.ts` (port + `Fact<T>` types, §C3),
`services/orders/src/index.ts` (ONE export line: `FIRST_ORDER_NUMBER`; §R OQ-7).

- [ ] Failing tests (§C4 table): every statement has `"tenant_id" = $1` for each alias (asserted per alias); bind
      arrays match placeholders; merchant id is bound, never interpolated; injection probe id is refused by the
      validator before SQL; mapping of NULL/absent rows per fact (no counter row → 0 orders; no theme row →
      published false; no settings row → `unavailable/not_configured`); one statement throwing → that fact
      `unavailable/read_failed`, others ok; gated suite: two tenants with adversarial rows (tenant B's product,
      customer, session, payment settings, carrier settings, theme, shipping zone, counter) never change tenant A's
      facts.
- [ ] Implement `PlatformMerchantFactsQuery.read(merchantId): Promise<MerchantFacts>` exactly per §C4.
- [ ] Run T3 commands (unit + where-guard scanner); commit. Opus pushes a draft PR so CI's db-integration job
      executes the gated suite.

**Amendments round 1 (binding)**

- **Plan review 1, finding 2 — one canonical merchant id for every read.**
  - In `PlatformMerchantFactsQuery.read(merchantId)` and `UnavailablePlatformMerchantFacts.read(merchantId)`: first
    `isMerchantId(merchantId)` exactly as today (invalid → `ValidationError`, zero DB events; no trimming or other
    repair). Then `const id = merchantId.toLowerCase();` and use `id` for every `runReadScoped(prisma, id, …)`, every
    statement bind and every log field `merchantId`.
  - Q5 addition: `read("00000000-0000-4000-8000-00000000000A")` → every `set_config` event's params are
    `["00000000-0000-4000-8000-00000000000a"]` and every query's first bind is that lowercase id; the result
    deep-equals `read("00000000-0000-4000-8000-00000000000a")` with the same recorded answers.
  - Gated integration addition (C4.5 file): `read(A.toUpperCase())` deep-equals `read(A)` and has the populated
    values listed in C4.5 (not zeros).

- **Plan review 1, finding 3 — a corrupt order counter is unavailable, never zero.** Replace §C4 S4's mapping:
  - 0 rows → `ordersPlaced = ok(0)`; S5 not run; `lastOrderAt = ok(null)` (unchanged).
  - Row: `n = Number(last_number)` (accept `number`, `bigint`, numeric `string`).
    - `Number.isSafeInteger(n)` and `n >= FIRST_ORDER_NUMBER - 1` → `ordersPlaced = ok(n - (FIRST_ORDER_NUMBER - 1))`;
      S5 rules unchanged.
    - Otherwise (non-integer, NaN, unsafe, or `n < FIRST_ORDER_NUMBER - 1`) → `ordersPlaced = unavailable("read_failed")`
      and `lastOrderAt = unavailable("read_failed")`, S5 NOT run, and one
      `logger.error("platform merchant facts inconsistent", { merchantId: id, fact: "ordersPlaced", error: "order counter out of range" })`.
  - No `max(0, …)` clamp anywhere.
  - Q7 replacement rows: `1000` → `ok(0)`, S5 not run, `lastOrderAt ok(null)`; `1001` → `ok(1)`, S5 runs; `1042` and
    `1042n` → `ok(42)`; `5` → both facts `unavailable/read_failed`, S5 not run, `logger.error` called once with the
    shape above; `"abc"` and `1000.5` → same as `5`.

### Task 4 — Merchant 360 route (sonnet)

**Files:** `apps/admin/src/application/platform/setup-progress.ts` (new) + test,
`apps/admin/src/application/platform/merchant-360.ts` (new, assembles profile + owner + domains + facts + setup)

- test, `apps/admin/src/composition.ts` (closure port wiring, no construction-time tenant field — §C5 names the
  `WiredAdmin` field and the `Pick<>` types), `apps/runtime/src/api.ts` only if §C5 says the Prisma client must be
  passed through, `apps/admin/src/http/platform-merchants-routes.ts` (add route) + tests,
  `apps/admin/src/http/platform-merchant-360.e2e.test.ts` (new; multi-tenant harness modelled on
  `merchant-onboarding-isolation.e2e.test.ts`).

Route: `GET /platform/merchants/:merchantId` (`platform:read`, strict) → `PlatformMerchant360` (§C5); unknown
merchant → 404 `NOT_FOUND`; the platform tenant id itself as `:merchantId` → 404 (it is not a merchant row).

- [ ] Failing tests: setup-progress table (each step done/not done/unknown + totals), assembler (a failed facts read
      leaves profile ok; owner missing → `owner: null`), route permissions matrix + single-mode 503 + 404s + malformed
      id 422, e2e: two merchants created through the real sign-up path; platform admin sees each one's facts;
      merchant A's admin calling `/platform/merchants/<B>` gets 403 (with and without forged header).
- [ ] Implement; boot test `apps/runtime/src/multi-tenant-boot.e2e.test.ts` and `apps/admin/src/tenant-mode-guard.test.ts`
      still pass unchanged (no new pinned field).
- [ ] Run T4 commands; commit.

**Amendments round 1 (binding)**

- **Plan review 1, finding 2 — the assembler reads domains and facts with the stored id.**
  - `assemblePlatformMerchant360`: step 1 calls `ports.findMerchant(merchantId)` with the validated request value.
    Every later port call (`listDomains`, `readStoreFacts`) and every log field uses `row.id` (the id Postgres
    returned, lowercase), and the DTO's merchant id is `row.id`.
  - Assembler test: input `"00000000-0000-4000-8000-00000000000B"`, fake `findMerchant` returns a row with id
    `"00000000-0000-4000-8000-00000000000b"` → `listDomains` and `readStoreFacts` are each called once with the
    lowercase id; the DTO id is lowercase.
  - e2e (`platform-merchant-360.e2e.test.ts`): `GET /platform/merchants/<B upper-case>` answers 200 with a body
    deep-equal to `GET /platform/merchants/<B lower-case>` (same profile, same non-empty `domains`).

**Amendments round 2 (binding)**

- **Plan review 2, R2-2 (OPTIONAL, accepted as a note).** Signup ids from `multi-tenant-signup.ts` are decimal-only,
  so the round-1 e2e comparison `GET /platform/merchants/<B upper-case>` vs lower-case is a smoke check only and is
  not case-variation evidence. Keep it, add the comment `// ids are decimal-only: smoke check, case handling is proven by the assembler and facts tests`
  above it, and do not change the shared harness. The case evidence is the Task 3 recording and gated cases and the
  Task 4 assembler case.

### Task 5 — app scaffold and shell (sonnet; UI)

Pre-step done by Opus before dispatch: `apps/platform-admin/package.json` (§C7) created and linked; lockfile
updated. The implementer stages `pnpm-lock.yaml` only if Opus says so in the brief.

**Files:** under `apps/platform-admin/`: `next.config.ts`, `tsconfig.json`, `vitest.config.ts`, `vitest.setup.ts`,
`eslint.config.mjs`, `postcss.config.mjs`, `README.md`, `src/app/{globals.css,icon.svg,icon.test.ts,brand-fonts.test.ts,layout.tsx,error.tsx,not-found.tsx,loading.tsx,forbidden/page.tsx,actions.ts}`,
`src/app/api/healthz/route.ts`, `src/components/{brand-mark.tsx,brand-mark.test.tsx,app-shell.tsx,sidebar-nav.tsx,mobile-nav.tsx,locale-switch.tsx,account-menu.tsx,sign-out-link.tsx,navigation.ts}`,
`src/components/states/{state-panel.tsx,mode-off-panel.tsx,retry-button.tsx,unavailable.tsx,cursor-pagination.tsx}` + tests,
`src/lib/{i18n.ts,i18n.test.ts,format.ts,env.ts,fetch-with-timeout.ts,public-origin.ts}`, `src/messages/{en.ts,ar.ts}`.
Copy map (copy verbatim / adapt / new, and what changes): survey-app `zz` (a) is binding for this task, with the
corrections at its end. `app-shell.tsx` keeps admin-web's sidebar/topbar/mobile/locale/theme/account structure and the
`lumo-canvas` responsive contract; header text "Morbeh Platform"; nav = Overview (`/`), Merchants (`/merchants`).

- [ ] Failing tests first: lock tests copied (they must pass against the copied files), i18n parity, state components
      (mode-off panel text in both locales, retry button calls `router.refresh`, unavailable renders the reason label,
      cursor pagination renders Previous on an empty later page and only page 1 + no query may say "no merchants").
- [ ] Implement. `pages` render placeholders only where T7/T8 will fill (`/` and `/merchants` show the shell + a
      heading; no data calls in T5).
- [ ] Run T5 commands (`platform-admin` test/typecheck/lint); commit.

**Amendments round 1 (binding)**

- **Plan review 1, finding 5 — the Next config adds no lint warning.** In `apps/platform-admin/next.config.ts` the
  headers method is exactly
  `headers() { return Promise.resolve([{ source: "/(.*)", headers: SECURITY_HEADERS }]); },` — not `async`. Do not edit
  `apps/admin-web/next.config.ts`, add a disable comment or raise the cap. `next-config.test.ts` asserts
  `await config.headers()` deep-equals `[{ source: "/(.*)", headers: SECURITY_HEADERS }]`. Matrix M.2.4 stays: eslint on
  the package with `--max-warnings=0` prints nothing and exits 0.

### Task 6 — platform sign-in, session, API client, guards (terra)

**Files:** `apps/platform-admin/src/middleware.ts` + test, `src/lib/auth/{claims.ts,config.ts,session.ts,session-cookie.ts,current-user.ts,safe-return-to.ts,native.ts,mfa-challenge.ts,mfa-cookies.ts,mfa-verify.ts,code-input.ts}` + tests,
`src/app/login/{page.tsx,native-login-form.tsx}` + test, `src/app/login/verify/*`, `src/app/login/setup/*`,
`src/app/auth/native-login/route.ts` + `verify/route.ts` + `setup/{start,confirm}/route.ts` + tests,
`src/app/logout/route.ts` + test, `src/lib/api/client.ts` + `client.test.ts`, `src/lib/api/route-contract.test.ts`
(ADAPTED copy per C6.8), `.env.example`, `scripts/ops/check-env-docs.mjs` (add scan dir), `.dependency-cruiser.cjs`
(OD-15 rules), plus (§R Q2/Q5) `src/lib/auth/{setup-routes.ts,mfa-setup.ts,two-step-setup.ts}`,
`src/components/auth/{auth-code-input,backup-codes-block,setup-key-block}.tsx`, `src/lib/client-boundary.test.ts`,
and `src/app/page.tsx` + `src/app/merchants/page.tsx` (swap T5's inert shell user for `await getCurrentUser()`).

Contracts: OD-10/OD-11/OD-12 + §C6 (session shape, claim checks, error codes on the login page, `ApiResult`).

- [ ] Failing tests: middleware matrix — no cookie → `/login?return_to=`; merchant-tenant staff token → cleared +
      `/login?error=not_platform`; `kind: "customer"` token → same; platform `viewer`/`operator` → `/forbidden`;
      platform admin → passes; expired/invalid → cleared + login; public prefixes pass. `readSession()` returns null
      for the same refused tokens. Login route: calls staff login only (assert the merchant URL is never fetched),
      `x-tenant-id` = `PLATFORM_ADMIN_TENANT_ID`, mfa/mfa_setup branches set the challenge cookies with
      `via=staff`, unsafe `return_to` → `/`. Client: no cookie → `unauthorized` without fetch; present-but-invalid
      cookie → no fetch; non-2xx envelope → `{ ok:false, status, code }`; timeout covers body read; never sends
      `ADMIN_API_TOKEN`. `route-contract.test.ts` passes for every path the app calls. Env docs check passes.
      `node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs arch` passes with the new rules
      and fails on a scratch import probe (described in the matrix; probe reverted).
- [ ] Implement; grep proves no `TENANT_DEFAULT_ID` and no `ADMIN_API_TOKEN` in `apps/platform-admin/src`.
- [ ] Run T6 commands; commit.

**Amendments round 1 (binding)**

- **Plan review 1, finding 4 — `src/lib/client-boundary.test.ts` is an ADAPTED copy, not verbatim** (overrides
  `contracts-app/c7.md` copy-map row 41).
  - Keep unchanged: the source walker, `isClientFile`, `VALUE_API_IMPORT`, `reachesServerOnly`, the directive and
    import-shape self-test (its sample strings may name `@/lib/api/platform` instead of `@/lib/api/staff`; same
    expectations), and the per-client-file check that no `"use client"` file value-imports a module that reaches
    `next/headers` / the server client.
  - Replace the count test with: `files.length > 0` and `clients.length >= 2`.
  - Replace "includes the Wave 1e Client Components" with a test that `names` contains
    `"components/states/retry-button.tsx"` and `"app/login/native-login-form.tsx"`. If either is not a client
    component in the real tree, use two client files that are in the T5/T6 file lists and say which in the report.
  - Replace the reachability self-test with: `reachesServerOnly(join(SRC, "lib", "api", "client.ts")) === true` and
    `reachesServerOnly(join(SRC, "lib", "format.ts")) === false`.
  - No assertion about merchant modules (`staff.ts`, `two-step.ts`, `finance-read-models.ts`,
    `security-transitions.ts`, account/settings components). Do not create those files.
  - Matrix: this file is in T6's run and must pass with the assertions above.

- **Opus finding O1 — matrix-app T6 dependency rule check.** The expected result of
  `grep -c "platform-admin-no-other-apps\|apps-no-platform-admin" .dependency-cruiser.cjs` is `2`: each rule name
  appears exactly once in the file, and no comment repeats either name.

### Task 7 — overview + merchants list pages (sonnet; UI)

**Files:** `apps/platform-admin/src/lib/api/platform.ts` (typed reads of `/platform/overview` and `/platform/merchants`),
`src/lib/platform/merchant-status.ts` (client-safe status values + labels), `src/app/page.tsx`,
`src/app/merchants/page.tsx`, `src/components/merchants/{merchants-table.tsx,merchants-toolbar.tsx,status-badge.tsx}`

- tests, message keys in both locales.

* [ ] Failing tests: overview shows the three status counts and total from the DTO and newest 5 (links to 360);
      `PLATFORM_MODE_OFF` → mode-off panel, no numbers; network/5xx → error card with Try again; list: search box
      submits `q` (GET form, no client fetch), status select, table columns name (bdi) / slug / owner email /
      status badge / created date (UTC); empty page 1 no query → "no merchants yet"; empty search → "no match";
      later empty page keeps Previous; `stack` cursor algorithm per §C2 pagination note.
* [ ] Implement with `@platform/ui` `Card`, `Badge`, `Button`, `Input`, `Table` primitives (names verified in §C7)
      and the T5 state components; RTL logical classes.
* [ ] Run T7 commands; commit.

### Task 8 — Merchant 360 page (sonnet; UI)

**Files:** `apps/platform-admin/src/lib/api/platform.ts` (add `getMerchant360`), `src/app/merchants/[merchantId]/page.tsx`,
`src/components/merchant-360/{profile-card.tsx,facts-grid.tsx,setup-progress.tsx,domains-list.tsx,fact-value.tsx}`

- tests, message keys.

* [ ] Failing tests: every fact kind renders `ok` value, `ok` null (the per-fact null label from §C3), and each
      `unavailable` reason label (never "0"); 404 → not-found page; mode-off; error + Try again; domains list marks
      primary + verified; setup progress "n of m" excludes `unknown` steps from m and lists them as "not tracked";
      labels say "orders placed (all time, includes cancelled)" and "payment methods enabled (not verified)".
* [ ] Implement; no client components except where interaction is needed (none expected).
* [ ] Run T8 commands; commit.

**Amendments round 1 (binding)**

- **Plan review 1, finding 3 — a failed order counter never shows as zero.** New page test: facts with
  `ordersPlaced` and `lastOrderAt` both `{ status: "unavailable", reason: "read_failed" }` → both cells show the
  `read_failed` label in en and ar; `queryByText("No orders yet")` (and the ar text of the same key) is null in
  `document.body`; the text of the orders-placed cell does not match `/(^|\D)0(\D|$)/`.

### Task 9 — infra files + docs (terra)

**Files:** `infrastructure/docker/platform-admin.Dockerfile`, `infrastructure/railway/platform-admin.railway.json`,
`infrastructure/railway/README.md` (service row + env section), `docs/DECISIONS.md` (next free D-number: one entry
for OD-1/2/4/7 "platform reads"), `docs/plans/phase-7/WP-15-platform-control-plane.md` (status: T15.1 partial, T15.2
first slice), `docs/KNOWN_GAPS.md` + `docs/architecture/23-platform-gap-register.md` (G-149…G-151: fabricated KPI route removed;
platform RBAC/impersonation open → PA-3; billing reads → PA-2), `docs/plans/README.md` package table row,
`apps/runtime/src/railway-config.test.ts` (three new assertions, 13 → 16; §R Q13).

- [ ] Dockerfile/railway json per survey-app `zz` (a) "Infra files"; `railway-config.test.ts` still passes.
- [ ] Docs edits; run T9 commands (prettier on touched md, env docs check, railway test); commit.

**Amendments round 1 (binding)**

- **Plan review 1, finding 7 — post-T9 counts and the final gate.**
  - T9's three `railway-config.test.ts` assertions are mandatory: the M.6 run prints `railway-config.test.ts (16 tests)`.
  - Final gate F3 (matrix-app) is replaced by these two commands; expected `exit=0` twice:
    1. `export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime exec vitest run src/tenant-mode-guard.test.ts src/railway-config.test.ts src/multi-tenant-boot.e2e.test.ts ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/tenant-mode-guard.test.ts ; echo "exit=$?"`
       → runtime prints `tenant-mode-guard.test.ts (16 tests)` and `railway-config.test.ts (16 tests)`.
    2. G-SCAN (preamble) → `{"violations":[],"stale":[],"open":[]}`.
  - `packages/db/src/prisma-tenant-where.guard.test.ts` is not part of any local gate; Linux CI runs it.

---

## 4. Review focus (for Sol, per task)

T1 strict pin ordering (refuse before any read), registry completeness, nothing else lost when removing the KPI
route. T2 cursor/total correctness, email search exactness, no change to existing tenancy consumers. T3 SQL tenant
predicates per alias, null semantics, failure isolation. T4 no construction-time tenant field, 404 for platform id,
e2e uses the real sign-up path. T6 every refusal path of the session (merchant token, customer token, wrong role),
no merchant login call, no service-token fallback. T7/T8 honest states, RTL, bdi.

## 5. Definition of done (PA-1)

- All tasks complete with Sol `SPEC: COMPLIANT` + `QUALITY: APPROVED` and Opus acceptance.
- Matrix "final gate" commands green on the integrated branch; CI green including db-integration with the T3 gated
  file's test count confirmed in the log.
- Whole-branch Sol review: "safe to deploy with platform-admin NOT deployed and TENANT_MODE=single: YES" and
  "no migration: YES".

## 6. Not in PA-1 (explicit)

Billing/subscriptions/MRR/order value (PA-2); suspend/reactivate/cancel, platform roles, impersonation, audit viewer,
password reset/invite for platform staff (PA-3); shared runtime-client package; e2e Playwright for the new app; k8s/
Caddy manifests.

## 7. Release (owner steps, asked once at the end)

Create the Railway service (Dockerfile path, env from `.env.example` platform-admin section, health `/api/healthz`,
domain); confirm production `AUTH_MODE=native` and the current `TENANT_MODE` (the app shows "multi-store mode is off"
under single); optional CODEOWNERS/BRAND_LOCK.md lines for the new app's locked files.

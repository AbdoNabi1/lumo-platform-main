# Backend survey for WP-15 (platform-admin) — summary

Read-only survey of branch `morbeh/platform-admin`, 2026-12-07. Detail and file:line evidence in the files below; nothing outside this folder was written.

| File                      | Question                                                                  |
| ------------------------- | ------------------------------------------------------------------------- |
| q01.md                    | services/platform-console                                                 |
| q02.md                    | services/tenancy, ADR-0014 8f, schema/tables                              |
| q03.md                    | Merchant self-serve onboarding: what a store creates, where facts live    |
| q04.md                    | Tenant resolution, existing cross-tenant paths, Prisma tenant-where guard |
| q05.md                    | Production TENANT_MODE                                                    |
| q06.md                    | Staff auth, roles/permissions, platform principal                         |
| q07.md                    | SecurityDelegation / impersonation                                        |
| q08.md                    | Audit port, sinks, viewing                                                |
| q09.md                    | EntitlementGuard / usage                                                  |
| q10.md                    | Headers, idempotency, rate limit, CSRF for a new app                      |
| zz-risks-options-files.md | Risks, 3 design options, files, corrections to earlier files              |

## The 10 most design-changing findings

1. **Production is `TENANT_MODE=single`; no merchant can join today** (`.env.example:355`, Railway README:139, ROADMAP:5, spec:12). Under single, `platformOperatorOnly` is a no-op and there is one tenant — platform-admin is only meaningful once the owner flips multi.
2. **Listing every merchant needs no cross-tenant read**: `tenancy.tenants`, `shop_domains`, `staff_directory`, `licensing.subscriptions/invoices/plans` are all in the single platform scope (`tenant_id` = deployment tenant, `id`/`shop_ref`/`tenant_ref` = merchant). `GET /tenants` already returns all stores, pinned to the platform tenant (ADR-0014 8f).
3. **There is no platform role.** `platform-admin` is the per-tenant _store-owner_ role (alias of `admin` = `*:*`); every merchant owner passes `tenancy:*`, `licensing:*`, `platform-console:*` permission checks. The only barrier is the per-route tenant pin (`platformOperatorOnly`), opt-in per route — a forgotten wrap on a route taking a target tenant is a cross-merchant leak. "Platform team staff" = ordinary staff of the deployment tenant.
4. **Merchant-scoped data can be read for any tenant by passing `tenantId` to existing per-call repos** (WP-10 done); the HTTP layer only ever supplies the token's tenant, so a pinned platform route must pass the target explicitly. RLS is inert (BYPASSRLS) and the operator DB role (ADR 8a–8e) is unbuilt — isolation is application `where {tenantId}` only.
5. **`check-prisma-tenant-where.mjs` only checks the tenant is _named_** (`/\b(tenantId|tenantRef)\b/`, exact `path|model.method` exemptions that fail if stale); a multi-boot guard also forbids any construction-time `tenantId` field except tenancy (frozen 1-entry exemption) — so platform readers must be closure ports taking the tenant as an argument.
6. **platform-console is a dead stub**: in-memory 14-number global snapshot, `ingest` never called (always zero state), no per-tenant dimension, no frontend uses `POST /platform/kpis`; only `PRODUCT` usage is ever metered (catalog), and `GET /usage-counters` from the platform tenant would not find merchant counters (they're stored `tenant_id = tenant_ref = merchant`).
7. **Missing read paths for plans/subscriptions/invoices**: licensing exposes only POST writes (+ coupons GET, usage GET); repos have no list-all/by-status; tenant list has cursor only (no search/filter/count) and `createdAt` is not in the aggregate/DTO; owner email is findable only by exact email; **country is not stored** (only currency+timezone).
8. **Impersonation is a Security-store record, not an identity**: delegator and delegate must be in the same tenant; no target tenant, approval, ended-at or mandatory reason; `StartImpersonation` mints a session row but no token carries an actor claim; revocation can't cut a JWT before its TTL (300–86 400 s; default 7 200; no session check in the guard path).
9. **Audit has one principal** (`AuditEvent`, `audit.ts:9-22`) and two sinks (`platform.audit_events` — no read path anywhere; hash-chained `security.audit_records` — viewable at `/security/audit` but the timeline omits `metadata`, where `impersonatedBy` lives). Dual-identity audit needs port + table + mapper + viewer changes.
10. **New-app plumbing is straightforward**: server-side only, `Authorization: Bearer` + `x-tenant-id` (ignored for authenticated calls under multi) + `Idempotency-Key` (24 h replay, in-flight → 409, not body-bound), 300 req/min per (tenant, principal) bucket, no CSRF/CORS in the API (bearer auth); use a distinct session cookie and also require `tenant_id === platform` + platform role because merchant JWTs verify against the same issuer/audience/JWKS. EntitlementGuard is not in any request path (G-78) and is not the right place for platform RBAC.

Options (see zz): (1) operator-pinned routes over existing per-call use cases — smallest, works day-one of multi; (2) platform-scope read model in services/platform-console fed by events — best for list/search/KPIs, needs a migration the owner deploys; (3) distinct operator DB role + router per ADR-0014 8a–8e — needs explicit owner sign-off, not a first slice.

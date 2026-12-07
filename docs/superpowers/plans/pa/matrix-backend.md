# PA-1 verification matrix — backend half (Tasks 1–4)

Binding with the plan and `contracts-backend/c1..c5.md`. Worktree `C:/Users/Abdo/Projects/lumo-platform-main-main`, branch `morbeh/platform-admin`.
All commands run in git-bash from the worktree root, spelled in full (no aliases). **Every command shell starts with:**

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
```

Windows notes: pass native tools `C:/…` paths; `timeout` is the GNU one in git-bash; the pipe `| tail` hides the exit code of the first command, so a failing run is recognised by the summary lines (`Test Files … failed`, `FAIL`), not by `$?` — or use `${PIPESTATUS[0]}`. No `pnpm install`, no database, no `prisma migrate`.

## 0. Verified facts about the commands (measured 2026-12-07 on `1cf80f9c`, before any PA-1 edit)

| Check                                                                                                                                                        | Result                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm.cjs` exists                                                                                                                                            | `C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs` ✔                                                                                                                                                                                                                   |
| package scripts                                                                                                                                              | `@platform/admin`, `@platform/tenancy`, `@platform/runtime`, `@platform/http`: `lint` (`eslint .`), `typecheck` (`tsc --noEmit`), `test` (`vitest run`), `test:coverage` — all present (their `package.json` lines 13-16). `@platform/orders` has the same four.                            |
| vitest file args are relative to the PACKAGE dir                                                                                                             | `--filter <pkg> exec vitest run src/…` (not `apps/admin/src/…`). `apps/admin/vitest.config.ts` includes `src/**/*.test.ts` (so `*.integration.test.ts` is collected and SKIPS without `DATABASE_URL_TEST`).                                                                                 |
| vitest form works                                                                                                                                            | `--filter @platform/tenancy exec vitest run src/application/tenancy-reads.use-case.test.ts` → `Test Files  1 passed (1)`, `Tests  3 passed (3)` ✔                                                                                                                                           |
| eslint form works                                                                                                                                            | `--filter @platform/admin exec eslint <files relative to apps/admin>` prints nothing and exits 0 when clean (~15-20 s) ✔; warnings print as `N:M  warning  …` and the exit code stays 0 (so COUNT them, plan §2)                                                                            |
| typecheck form                                                                                                                                               | `--filter @platform/tenancy typecheck` prints only `$ tsc --noEmit` and exits 0 (8 s) ✔; admin/runtime need `NODE_OPTIONS=--max-old-space-size=8192` and `timeout 900` (not run here — slow)                                                                                                |
| where-guard scanner                                                                                                                                          | prints `{"violations":[],"stale":[],"open":[]}` at HEAD ✔                                                                                                                                                                                                                                   |
| **`packages/db/src/prisma-tenant-where.guard.test.ts` is RED at baseline on this Windows checkout** (`Tests  21 failed (21)`, "Invalid or unexpected token") | pre-existing, unrelated to PA-1 → do NOT use it as a gate (OQ-10); the exported-scanner command below is the gate                                                                                                                                                                           |
| `prettier --check`                                                                                                                                           | warns on EVERY existing file here (CRLF working copies) → not a gate. Formatting is applied by the pre-commit hook (`.husky/pre-commit` → `pnpm lint-staged`; `.lintstagedrc.json`: `eslint --fix` + `prettier --write` on `*.ts`, `prettier --write` on md/json). Never use `--no-verify`. |

### Baselines to compare against (measured today)

| Suite / scope                                                                                                                                                                                                                                 | Baseline output                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@platform/tenancy` full `vitest run`                                                                                                                                                                                                         | `Test Files  14 passed \| 1 skipped (15)`, `Tests  110 passed \| 2 skipped (112)` (the skipped file is `prisma-repositories.integration.test.ts`, no DB)                                                                                                                        |
| `@platform/runtime`: `src/multi-tenant-boot.e2e.test.ts` + `src/tenant-mode-guard.test.ts`                                                                                                                                                    | `Test Files  2 passed (2)`, `Tests  38 passed (38)` (22 + 16), ~35 s                                                                                                                                                                                                            |
| `@platform/admin`: `src/tenant-mode-guard.test.ts` + `src/http/server.multi-tenant.test.ts`                                                                                                                                                   | `Test Files  2 passed (2)`, `Tests  33 passed (33)` (24 + 9)                                                                                                                                                                                                                    |
| `@platform/admin`: `merchant-onboarding-isolation.e2e` (21), `tenancy-routes` (2), `server.multi-tenant-guard` (6), `licensing-platform-only.e2e` (4), `shop-domains-routes` (3), `store-domains-routes` (7), `merchant-onboarding.test` (15) | `Test Files  7 passed (7)`, `Tests  58 passed (58)`, ~26 s                                                                                                                                                                                                                      |
| eslint warnings, `@platform/admin`                                                                                                                                                                                                            | `src/composition.ts` 1 (`registerSubject`, L1579); `admin-routes.ts`, `tenancy-routes.ts`, `interfaces/tenancy.admin-controller.ts`, `merchant-onboarding-isolation.e2e.test.ts`, `testing/multi-tenant-signup.ts`, `infrastructure/cross-context/customer-segment-query.ts`: 0 |
| eslint warnings, `@platform/tenancy` (`domain/repositories.ts`, `infrastructure/prisma-repositories.ts`, `infrastructure/in-memory-repositories.ts`, `interfaces/tenancy.controller.ts`, `composition.ts`, `index.ts`)                        | 13 (`composition.ts` 2, `in-memory-repositories.ts` 11)                                                                                                                                                                                                                         |

**Shared gate commands** (referenced below as G-SCAN, G-TC-_, G-LINT-_):

G-SCAN — Prisma where-guard through its exported scanner (the CLI is silent on Windows):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
node -e "import('./scripts/dev/check-prisma-tenant-where.mjs').then(async m=>console.log(JSON.stringify(await m.scanPrismaTenantWhere(process.cwd()))))"
```

Must print exactly `{"violations":[],"stale":[],"open":[]}` after EVERY task. Any other output blocks the commit; never edit `EXEMPTIONS` (stale entries fail too).

G-TC-ADMIN:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
NODE_OPTIONS=--max-old-space-size=8192 timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin typecheck
```

Must end with `$ tsc --noEmit` and no `error TS…` lines; exit 0.

G-TC-TENANCY (quick):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
NODE_OPTIONS=--max-old-space-size=8192 timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/tenancy typecheck
```

G-TC-RUNTIME (consumes `@platform/admin` types; needed whenever `WiredAdmin`/`AdminWiringDeps` changes):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
NODE_OPTIONS=--max-old-space-size=8192 timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime typecheck
```

G-TC-ORDERS (T3 only, after the one-line export):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
NODE_OPTIONS=--max-old-space-size=8192 timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/orders typecheck
```

Lint rule for every task: run eslint on the touched files (list per task), and **report before/after warning counts**; run it once BEFORE the first edit of a task to capture the baseline (the table above is the HEAD baseline). New files must have 0 warnings; touched pre-existing files must not gain any. `@typescript-eslint/require-await` is the usual offender: no `async` function without `await`.

---

## Task 1 — strict pin, registry, KPI removal

**Files touched:** `apps/admin/src/http/platform-only.ts` (new), `platform-only.test.ts` (new), `platform-routes.registry.test.ts` (new), `admin-routes.ts`, `platform-console-routes.ts` (delete), `interfaces/platform-console.admin-controller.ts` (delete), `composition.ts`, `merchant-onboarding-isolation.e2e.test.ts` (C1.7).

1. Greps first (prove the removal is complete; run after the edits):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
git grep -n -E "platform-console-routes|platformConsoleRoutes|platform-console.admin-controller|PlatformConsoleAdminController|wirePlatformConsole|admin\.platformConsole|platform-console:kpis:read|/platform/kpis" -- apps packages services scripts
```

Expected remaining matches: ONLY `merchant-onboarding-isolation.e2e.test.ts` (the new "gone: 404" test names `/platform/kpis`), `platform-routes.registry.test.ts` (R4/R5), `apps/runtime/src/api.ts:481` (comment naming `platformConsole`) and `services/platform-console/**`. Nothing in `apps/admin/src` except those two tests. 2. Tests:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/http/platform-only.test.ts src/http/platform-routes.registry.test.ts src/http/merchant-onboarding-isolation.e2e.test.ts src/http/tenancy-routes.test.ts src/http/server.multi-tenant.test.ts src/http/server.multi-tenant-guard.test.ts src/http/licensing-platform-only.e2e.test.ts src/tenant-mode-guard.test.ts 2>&1 | grep -E "✓|↓|×|FAIL|Test Files|Tests " | tail -40
```

**Must print:** `Test Files  8 passed (8)`; `Tests  N passed (N)` with `N ≥ 87` (66 existing = 21 + 2 + 9 + 6 + 4 + 24, plus ≥ 13 in `platform-only.test.ts` per C1.5 and 8 in the registry test per C1.6); no `failed`, no `skipped`, no `FAIL` line. `merchant-onboarding-isolation.e2e.test.ts` keeps 21 tests (one `it` replaced by one `it`). 3. Runtime suites that must stay green (the removed key `platformConsole` must not break the boot walk):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime exec vitest run src/multi-tenant-boot.e2e.test.ts src/tenant-mode-guard.test.ts 2>&1 | grep -E "✓|↓|×|FAIL|Test Files|Tests " | tail -12
```

**Must print:** `Test Files  2 passed (2)`, `Tests  38 passed (38)` (unchanged). 4. G-TC-ADMIN, G-TC-RUNTIME (both exit 0, no `error TS`). 5. Lint (expect: no output, or exactly the 1 baseline warning in `src/composition.ts`):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec eslint src/http/platform-only.ts src/http/platform-only.test.ts src/http/platform-routes.registry.test.ts src/http/admin-routes.ts src/composition.ts src/http/merchant-onboarding-isolation.e2e.test.ts 2>&1 | tail -15
```

Must show at most `✖ 1 problem (0 errors, 1 warning)` naming `composition.ts … registerSubject`; new files 0. 6. G-SCAN → `{"violations":[],"stale":[],"open":[]}`. 7. Review checks (manual, listed for Sol): `platformOperatorOnly`/`pinRoutesToTenant` bodies byte-identical (`git diff -- apps/admin/src/http/tenancy-routes.ts` is EMPTY); `git diff --stat` shows `services/platform-console/**` and `apps/admin/package.json` untouched; no `/platform/` route registered outside `platformRoutes()`.

## Task 2 — merchant search, overview, profile read

**Files touched:** `services/tenancy/src/domain/repositories.ts`, `infrastructure/prisma-repositories.ts`, `infrastructure/in-memory-repositories.ts`, `application/merchant-directory.ts` (new), `application/merchant-cursor.ts` (new), `application/search-merchants.use-case.ts` (new), `application/merchant-overview.use-case.ts` (new), `application/get-merchant-profile.use-case.ts` (new) + tests (`search-merchants.use-case.test.ts`, `merchant-overview.use-case.test.ts`, `get-merchant-profile.use-case.test.ts`, `merchant-cursor.test.ts`, `infrastructure/prisma-merchant-search.test.ts` for the recording client, optional in-memory repository test), `interfaces/tenancy.controller.ts`, `composition.ts`, `index.ts`; `apps/admin/src/interfaces/tenancy.admin-controller.ts`, `apps/admin/src/http/platform-merchants-routes.ts` (new) + `platform-merchants-routes.test.ts` (new), `admin-routes.ts`, `merchant-onboarding-isolation.e2e.test.ts` (adds the 403 tests of C1.7's last paragraph).

1. Tenancy package (all, not only new files — the existing consumers must stay green):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/tenancy exec vitest run 2>&1 | grep -E "✓|↓|×|FAIL|Test Files|Tests " | tail -30
```

**Must print:** `Test Files  M passed | 1 skipped (M+1)` with `M ≥ 14 + 5` new files; `Tests  K passed | 2 skipped (K+2)` with `K ≥ 110 + 25` (C2.8 rows U1-U12 expand to ≥ 25 cases); the only skipped file is `prisma-repositories.integration.test.ts` (2 tests); no `failed`. 2. Admin tests:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/http/platform-merchants-routes.test.ts src/http/platform-only.test.ts src/http/platform-routes.registry.test.ts src/http/tenancy-routes.test.ts src/http/merchant-onboarding-isolation.e2e.test.ts src/http/server.multi-tenant.test.ts src/http/server.multi-tenant-guard.test.ts src/merchant-onboarding/merchant-onboarding.test.ts src/http/shop-domains-routes.test.ts src/http/store-domains-routes.test.ts src/tenant-mode-guard.test.ts 2>&1 | grep -E "✓|↓|×|FAIL|Test Files|Tests " | tail -40
```

**Must print:** `Test Files  11 passed (11)`; `Tests` = (T1 total 87+) + new route tests (C2.7 rows P1-P19 ≥ 19) + the extra e2e assertions, **all passed**, none skipped. Existing counts must not drop: isolation 21 + added, tenancy-routes 2, merchant-onboarding 15, shop-domains 3, store-domains 7, server.multi-tenant 9, guard 6, tenant-mode-guard 24. 3. G-TC-TENANCY, G-TC-ADMIN, G-TC-RUNTIME. 4. Lint:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/tenancy exec eslint src/domain/repositories.ts src/infrastructure/prisma-repositories.ts src/infrastructure/in-memory-repositories.ts src/interfaces/tenancy.controller.ts src/composition.ts src/index.ts src/application/merchant-directory.ts src/application/merchant-cursor.ts src/application/search-merchants.use-case.ts src/application/merchant-overview.use-case.ts src/application/get-merchant-profile.use-case.ts 2>&1 | tail -25
timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec eslint src/interfaces/tenancy.admin-controller.ts src/http/platform-merchants-routes.ts src/http/platform-merchants-routes.test.ts src/http/admin-routes.ts src/http/merchant-onboarding-isolation.e2e.test.ts 2>&1 | tail -15
```

**Must show:** tenancy `✖ 13 problems (0 errors, 13 warnings)` — exactly the baseline (composition 2 + in-memory 11); admin: no output. (If the new test files are added to the tenancy command, they must add 0.) 5. G-SCAN → `{"violations":[],"stale":[],"open":[]}`. This is the key gate of T2: every new `client.tenant.*` / `client.staffDirectoryEntry.*` call names `tenantId`. 6. Review greps:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
git grep -n -E "createFakePrisma" -- services/tenancy/src apps/admin/src/http/platform-merchants-routes.test.ts
git grep -n -E "\.search\(|ownerEmailsOf|findRecord|countByStatus" -- services apps packages | head -30
git diff -- apps/admin/src/http/tenancy-routes.ts
```

First: no match in the new test files (recording client only). Second: callers only in tenancy + the new admin controller methods. Third: EMPTY (the old `GET /tenants`, `toTenantDto`, `TenantDto` untouched).

## Task 3 — per-merchant facts query

**Files touched:** `apps/admin/src/application/platform/merchant-facts.ts` (new), `apps/admin/src/infrastructure/cross-context/platform-merchant-facts-query.ts` (new) + `.test.ts` (new) + `.integration.test.ts` (new, gated), `services/orders/src/index.ts` (one export line).

1. New + neighbouring tests:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/infrastructure/cross-context/platform-merchant-facts-query.test.ts src/infrastructure/cross-context/platform-merchant-facts-query.integration.test.ts src/infrastructure/cross-context/customer-segment-query.test.ts src/infrastructure/cross-context/prisma-customer-segment-query.integration.test.ts 2>&1 | grep -E "✓|↓|×|FAIL|Test Files|Tests " | tail -20
```

**Must print** (no `DATABASE_URL_TEST` locally): `Test Files  2 passed | 2 skipped (4)`; `Tests  Q passed | S skipped (Q+S)` with `Q ≥ 23 + the existing customer-segment-query.test.ts count` (rows Q1-Q23 of C4.4; Q5 may be a `it.each`), the two `*.integration.test.ts` files shown as `↓ … skipped`. **A gated file that runs 0 tests because of a typo is still "skipped"** — Opus therefore confirms in the CI db-integration log that `platform-merchant-facts-query.integration.test.ts` executed its tests (count from C4.5: ≥ 4 `it`s) and passed. 2. Unit file alone, with the numbers a reviewer reads:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 300 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/infrastructure/cross-context/platform-merchant-facts-query.test.ts 2>&1 | grep -E "✓|×|FAIL|Test Files|Tests " | tail -8
```

`Test Files  1 passed (1)`, `Tests  ≥ 23 passed`. 3. Export proof + orders typecheck:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
git grep -n "FIRST_ORDER_NUMBER" -- services/orders/src/index.ts apps/admin/src
```

Must show exactly one line in `services/orders/src/index.ts` (`export { FIRST_ORDER_NUMBER } from "./domain/value-objects/order-number";`) and the import(s) in `platform-merchant-facts-query.ts` (+ test); **no literal `1000` / `1001`** in the new module (`git grep -n -E "\b(1000|1001)\b" -- apps/admin/src/infrastructure/cross-context/platform-merchant-facts-query.ts` → no match; the test may use the literals in fixtures).
Then G-TC-ORDERS and G-TC-ADMIN. 4. SQL hygiene greps (must print nothing):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
git grep -n -E '\$queryRaw`|\$executeRaw`|queryRawUnsafe\(`' -- apps/admin/src/infrastructure/cross-context/platform-merchant-facts-query.ts
git grep -n -E "Promise\.all|runInTransaction|\.\$transaction" -- apps/admin/src/infrastructure/cross-context/platform-merchant-facts-query.ts
```

(static strings only; one `runReadScoped` per statement, sequential). 5. Lint:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec eslint src/application/platform/merchant-facts.ts src/infrastructure/cross-context/platform-merchant-facts-query.ts src/infrastructure/cross-context/platform-merchant-facts-query.test.ts src/infrastructure/cross-context/platform-merchant-facts-query.integration.test.ts 2>&1 | tail -15
timeout 300 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/orders exec eslint src/index.ts 2>&1 | tail -8
```

admin: no output (0 warnings). orders: capture the baseline BEFORE the edit (not measured here) and show the same count after. 6. G-SCAN → `{"violations":[],"stale":[],"open":[]}` and **no new `EXEMPTIONS` key** (`git diff -- scripts/dev/check-prisma-tenant-where.mjs` EMPTY). 7. Opus pushes a draft PR so CI's db-integration job runs the gated file; the T3 commit is not "done" until that log line is confirmed (plan §3 T3).

## Task 4 — Merchant 360 route

**Files touched:** `apps/admin/src/application/platform/setup-progress.ts` (new) + `.test.ts`, `merchant-360.ts` (new) + `.test.ts`, `apps/admin/src/interfaces/platform-merchant-360.admin-controller.ts` (new) + `.test.ts`, `apps/admin/src/composition.ts`, `apps/admin/src/http/platform-merchants-routes.ts` (+ tests in `platform-merchants-routes.test.ts`), `apps/admin/src/http/platform-merchant-360.e2e.test.ts` (new). `apps/runtime/src/api.ts` is NOT touched (C5.4).

1. Tests:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/application/platform/setup-progress.test.ts src/application/platform/merchant-360.test.ts src/interfaces/platform-merchant-360.admin-controller.test.ts src/http/platform-merchants-routes.test.ts src/http/platform-merchant-360.e2e.test.ts src/http/platform-only.test.ts src/http/platform-routes.registry.test.ts src/http/merchant-onboarding-isolation.e2e.test.ts src/http/server.multi-tenant.test.ts src/http/server.multi-tenant-guard.test.ts src/tenant-mode-guard.test.ts src/infrastructure/cross-context/platform-merchant-facts-query.test.ts 2>&1 | grep -E "✓|↓|×|FAIL|Test Files|Tests " | tail -40
```

**Must print:** `Test Files  12 passed (12)`; `Tests  all passed`, none skipped, with at least: setup-progress 13 (T1-T13), merchant-360 10 (A1-A10), controller 5 (K1-K5), the route-file rows H1-H9 + C2.7 rows, the e2e's 8 scenario steps. The registry test now has a NON-VACUOUS pass: R1 lists `GET /platform/merchants`, `GET /platform/overview`, `GET /platform/merchants/:merchantId` as marked (add this assertion in R7: `platformPaths.length === 3` — expected set exactly those three). 2. **Boot guards unchanged and green** (the new `platformMerchant360` key must not trip the construction-time tenant ban):

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime exec vitest run src/multi-tenant-boot.e2e.test.ts src/tenant-mode-guard.test.ts 2>&1 | grep -E "✓|↓|×|FAIL|Test Files|Tests " | tail -12
```

**Must print** `Test Files  2 passed (2)`, `Tests  38 passed (38)` — identical to baseline. `git diff -- apps/runtime apps/admin/src/tenant-mode-guard.ts apps/admin/src/tenant-mode-guard.test.ts` EMPTY (no exemption added, `TENANT_PIN_EXEMPTIONS` still 1 entry). 3. G-TC-ADMIN and G-TC-RUNTIME (both clean). 4. Lint:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec eslint src/application/platform/setup-progress.ts src/application/platform/setup-progress.test.ts src/application/platform/merchant-360.ts src/application/platform/merchant-360.test.ts src/interfaces/platform-merchant-360.admin-controller.ts src/interfaces/platform-merchant-360.admin-controller.test.ts src/http/platform-merchants-routes.ts src/http/platform-merchants-routes.test.ts src/http/platform-merchant-360.e2e.test.ts src/composition.ts 2>&1 | tail -15
```

**Must show** at most the single baseline `composition.ts … registerSubject` warning; everything else 0. 5. G-SCAN → `{"violations":[],"stale":[],"open":[]}`. 6. Grep proofs:

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
git grep -n -E "tenantId|defaultTenantId|pinnedTenantId" -- apps/admin/src/application/platform apps/admin/src/interfaces/platform-merchant-360.admin-controller.ts ':!*.test.ts'
git grep -n -E "platformMerchant360|PlatformMerchant360AdminController|platformMerchantFacts" -- apps/admin/src/composition.ts
```

First: no match (the only tenant-bearing words are `platformTenantId`/`merchantId`, which the boot guard regex does not match; if `tenantId` appears, rename). Second: the `AdminWiringDeps` field, the `WiredAdmin` field, the builder, the wiring — nothing else.

---

## Final backend gate (T1-T4 integrated; Opus runs)

```bash
cd C:/Users/Abdo/Projects/lumo-platform-main-main
export pnpm_config_verify_deps_before_run=false
# 1. tenancy full suite
timeout 600 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/tenancy exec vitest run 2>&1 | grep -E "Test Files|Tests |FAIL" | tail -5
# 2. every admin file named in T1-T4 (union), one run
timeout 1200 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/application/platform src/interfaces/platform-merchant-360.admin-controller.test.ts src/http/platform-only.test.ts src/http/platform-routes.registry.test.ts src/http/platform-merchants-routes.test.ts src/http/platform-merchant-360.e2e.test.ts src/http/merchant-onboarding-isolation.e2e.test.ts src/http/tenancy-routes.test.ts src/http/server.multi-tenant.test.ts src/http/server.multi-tenant-guard.test.ts src/http/licensing-platform-only.e2e.test.ts src/merchant-onboarding src/infrastructure/cross-context/platform-merchant-facts-query.test.ts src/infrastructure/cross-context/platform-merchant-facts-query.integration.test.ts src/tenant-mode-guard.test.ts 2>&1 | grep -E "Test Files|Tests |FAIL|↓" | tail -12
# 3. runtime boot suites
timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime exec vitest run src/multi-tenant-boot.e2e.test.ts src/tenant-mode-guard.test.ts 2>&1 | grep -E "Test Files|Tests |FAIL" | tail -5
# 4. the full admin suite (slow; Opus only)
timeout 1800 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run 2>&1 | grep -E "Test Files|Tests |FAIL" | tail -8
# 5. scanner
node -e "import('./scripts/dev/check-prisma-tenant-where.mjs').then(async m=>console.log(JSON.stringify(await m.scanPrismaTenantWhere(process.cwd()))))"
```

Expected: (1) `Test Files  M passed | 1 skipped`, 0 failed; (2) 0 failed, exactly the 2 gated/integration files absent from `FAIL`, the facts integration file shown skipped (`↓`) locally; (3) `Test Files  2 passed (2)`, `Tests  38 passed (38)`; (4) 0 `FAIL`, no test-count regression versus the pre-PA-1 count (record the count before T1 with the same command on a clean checkout of `1cf80f9c` if a number is wanted — not measured here, the suite takes many minutes); (5) `{"violations":[],"stale":[],"open":[]}`.
Then G-TC-TENANCY, G-TC-ORDERS, G-TC-ADMIN, G-TC-RUNTIME, the eslint commands of the four tasks with warning counts equal to the baselines (admin `composition.ts` 1; tenancy 13; everything new 0), and (Opus) `scripts/ops/check-lint-warnings.mjs` (MAX_WARNINGS untouched).
Optional architecture check, not run here (slow): `node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs arch` (`depcruise packages services apps --config .dependency-cruiser.cjs`) must stay green — the new `apps/admin` → `@platform/orders` / `@platform/security` imports are public-entry imports and `apps/admin` already depends on both (`package.json:63` security; orders is imported by `customer-segment-query.ts:3`).
Definition of done for the backend half (plan §5): all four tasks green above; CI db-integration log shows the T3 gated file executed; Sol answers "safe with platform-admin NOT deployed and TENANT_MODE=single: YES" (the strict pin returns 503, the removed KPI route is gone, `GET /tenants` and every merchant route behave as before) and "no migration: YES" (`git diff --stat -- packages/db/prisma` EMPTY).

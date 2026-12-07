# Verification matrix — app half: Tasks 5–9 and the FINAL GATE

> Binding companion to `2026-12-07-platform-admin-pa1.md` (§2 Commands, §5 Definition of done), `contracts-app/c6.md`, `c7.md`, `infra.md`. Backend tasks T1–T4 are in `matrix-backend.md`; the final gate below
> includes them by reference. All commands are **bash (git-bash)**, run from the worktree root, fully expanded. Every block starts with `export pnpm_config_verify_deps_before_run=false`.
> Expected outputs marked "measured" were produced on this host on 2026-12-07 with the same command shape; the others are what the finished work must print.

## M.0 Conventions

```bash
# P = the preamble used in EVERY block below (copy it whole)
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main
# PNPM = node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs   (spelled out in every command)
```

- **Pass criteria.** vitest: the summary lines `Test Files  N passed (N)` and `Tests  M passed (M)`, no `failed`, no `skipped`, no `todo`, exit code 0. tsc: exit 0 and no `error TS`. eslint: no output, exit 0. depcruise: `✔ no dependency violations found (… modules, … dependencies cruised)`.
- **Capture the exit code** by ending a block with `; echo "exit=$?"`. A command that prints `exit=0` and the expected lines passes.
- **Full Next suites** (`vitest run` over the whole package) use `--maxWorkers=2 --minWorkers=1` (flags verified accepted by vitest 2.1.9 on this host). Single-file runs do not need them.
- **Quote bracketed paths**: `'src/app/merchants/[merchantId]/page.test.tsx'` (an unquoted `[merchantId]` is a shell glob).
- **`next build` is NOT run locally** (Windows symlink `EPERM` when Next copies the `standalone` output). CI (`.github/workflows/ci.yml`, job "Lint, typecheck, build, test": env docs → lint cap → typecheck → build → test → coverage → arch → audit) is the build check; the first CI run on the draft PR is part of the gate (M.7).
- **`prettier --check` on this Windows checkout needs `--end-of-line auto`.** The index is LF but the working tree is CRLF (`core.autocrlf=true`), and the shared config says `endOfLine: "lf"`, so a plain `prettier --check` reports every pre-existing file (measured: `middleware.ts`, `package.json`, `README.md`, … all `[warn]`). With `--end-of-line auto` pre-existing files pass (measured) and new LF files pass too.
- Brackets/quoting, CRLF and the baseline numbers below were measured on the unmodified tree (`1cf80f9c`).
- Run the implementer's own eslint with `--max-warnings=0` (the repo's cap, `scripts/ops/check-lint-warnings.mjs:30-34` `MAX_WARNINGS = 473`, counts every warning the new app adds; the target for a new app is 0).

### Scripts verified to exist (re-check after Opus links the new package)

| Package (filter)             | Scripts used below                                                                            | Verified                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `platform-admin`             | `dev build start lint typecheck test test:coverage`                                           | declared in C7.1 (copy of admin-web's list); `--filter platform-admin` resolves only after Opus's link step |
| `admin-web` (reference only) | `lint typecheck test test:coverage`                                                           | `apps/admin-web/package.json:9-14`                                                                          |
| `@platform/admin`            | `lint typecheck test test:coverage`                                                           | `apps/admin/package.json` (measured)                                                                        |
| `@platform/tenancy`          | `lint typecheck test test:coverage`                                                           | `services/tenancy/package.json` (measured)                                                                  |
| `@platform/runtime`          | `lint typecheck test test:coverage` (+ dev/start scripts)                                     | `apps/runtime/package.json` (measured)                                                                      |
| `@platform/db`               | `lint typecheck test test:coverage db:*`                                                      | `packages/db/package.json` (measured)                                                                       |
| root                         | `arch` = `depcruise packages services apps --config .dependency-cruiser.cjs` · `format:check` | `package.json` scripts                                                                                      |

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && for p in apps/platform-admin apps/admin services/tenancy apps/runtime packages/db; do node -e "const s=require('./$p/package.json').scripts; console.log('$p', ['lint','typecheck','test','test:coverage'].filter(k=>!s[k]).join(',')||'ok')"; done
```

Expected: five lines, each `<path> ok` (the first only once the app exists).

## M.1 Gates every task runs before its commit (G-GIT)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && git diff --cached --stat && git diff --cached --name-only | grep -E '^(\.claude/worktrees/|docs/superpowers/plans/pa/|pnpm-lock\.yaml|\.github/CODEOWNERS|docs/ui/BRAND_LOCK\.md|AGENTS\.md|packages/(ui|design)/|apps/admin-web/)' ; echo "forbidden-staged-exit=$?"
```

Expected: the `--stat` lists only the task's own files; the `grep` prints nothing and `forbidden-staged-exit=1` (grep found no match). (`pnpm-lock.yaml` is staged only when Opus's brief says so, then the line is expected for that one commit.)
Commit subject lowercase, ≤ 100 chars per line, `Co-Authored-By` trailer; never `--no-verify`, `git add -A`, `git add .`, `git add -N`, `git stash`.

### G-LOCK — nothing locked or foreign changed (run in T5 and again at the final gate)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && git diff --name-only 1cf80f9c -- apps/admin-web packages/ui packages/design .github/CODEOWNERS docs/ui/BRAND_LOCK.md AGENTS.md ; echo "locked-diff-exit=$?"
```

Expected: no file names printed. (`1cf80f9c` = branch base.)

---

## M.2 Task 5 — app scaffold and shell (sonnet; UI)

**Pre-conditions (Opus):** `apps/platform-admin/package.json` (C7.1) exists, deps linked, `pnpm-lock.yaml` updated, T1 merged. The implementer runs no install.

**Test files (K = 20)** — all under `apps/platform-admin/`:

```
src/app/icon.test.ts                         src/app/brand-fonts.test.ts                 src/components/brand-mark.test.tsx   (locked copies)
src/lib/i18n.test.ts                         src/lib/format.test.ts                      src/lib/env.test.ts
src/lib/public-origin.test.ts                src/lib/fetch-with-timeout.test.ts          src/next-config.test.ts
src/app/api/healthz/route.test.ts            src/app/forbidden/page.test.tsx             src/app/not-found.test.tsx
src/components/app-shell.test.tsx            src/components/account-menu.test.tsx        src/components/navigation.test.tsx
src/components/states/state-panel.test.tsx   src/components/states/retry-button.test.tsx src/components/states/mode-off-panel.test.tsx
src/components/states/unavailable.test.tsx   src/components/states/cursor-pagination.test.tsx
```

### M.2.1 Lock tests first (they must pass against the byte-identical copies)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec vitest run src/app/icon.test.ts src/app/brand-fonts.test.ts src/components/brand-mark.test.tsx ; echo "exit=$?"
```

Expected (measured against admin-web with the same files): `✓ src/app/icon.test.ts (4 tests)`, `✓ src/app/brand-fonts.test.ts (3 tests)`, `✓ src/components/brand-mark.test.tsx (5 tests)`, `Test Files  3 passed (3)`, `Tests  12 passed (12)`, `exit=0`.

### M.2.2 Byte-identity of the locked files (CR-insensitive)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && for f in app/globals.css app/icon.svg app/icon.test.ts app/brand-fonts.test.ts components/brand-mark.tsx components/brand-mark.test.tsx; do diff <(tr -d '\r' < apps/admin-web/src/$f) <(tr -d '\r' < apps/platform-admin/src/$f) > /dev/null && echo "IDENTICAL $f" || echo "DIFFERENT $f"; done; diff <(tr -d '\r' < apps/admin-web/src/app/layout.tsx) <(tr -d '\r' < apps/platform-admin/src/app/layout.tsx)
```

Expected: six lines `IDENTICAL …` (no `DIFFERENT`), then the `layout.tsx` diff shows exactly three hunks and nothing else: `15,18d14` (the comment + three `@fontsource/ibm-plex-sans-arabic/{400,500,600}.css` imports removed), `title: "Morbeh — Dashboard"` → `title: "Morbeh Platform"`, `description: "Morbeh commerce admin, built on the Morbeh Design System."` → `description: "Morbeh platform admin — the internal dashboard for the Morbeh team."`.
If any locked file differs: stop, copy again, never edit it or its test.

### M.2.3 Remaining T5 tests + whole-package suite

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec vitest run --maxWorkers=2 --minWorkers=1 ; echo "exit=$?" ; find apps/platform-admin/src -name '*.test.ts' -o -name '*.test.tsx' | wc -l
```

Expected: `Test Files  20 passed (20)`, `Tests  … passed (…)` (no failed/skipped), `exit=0`, and the `find … | wc -l` number equals the `Test Files` N (no test file silently outside the `include`). Required behaviours the implementer's tests pin (Sol checks by reading `--reporter=verbose`): i18n parity (8 tests: 4 locales + 4 dictionary); `ModeOffPanel` text in en and ar; `RetryButton` calls `router.refresh`; `Unavailable` renders the reason label and never `0`; `CursorPagination` page1→2→3→back→back URLs, `q`/`status` preserved, renders Previous (enabled) on an empty later page, `null` on page 1 with no next page; `AppShell` header text "Morbeh Platform", nav Overview + Merchants, `<a href="/logout">` (not `next/link`), `lumo-canvas`; `next-config.test.ts` (C7.2).

### M.2.4 Typecheck, lint, format, arch

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin typecheck ; echo "exit=$?"
```

Expected: `exit=0`, no `error TS`. (`next-env.d.ts` and `.next/types` do not exist yet and need not: the same holds for admin-web in CI where `typecheck` runs before `build`.)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec eslint --max-warnings=0 . ; echo "exit=$?"
```

Expected: no output, `exit=0` (before = 0 warnings: new app; after = 0). Report both counts.

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs exec prettier --check --end-of-line auto "apps/platform-admin/**/*.{ts,tsx,mjs,json,css}" ; echo "exit=$?"
```

Expected: `All matched files use Prettier code style!`, `exit=0` (on failure: `prettier --write` the NEW files only; never the locked copies — they are already formatted, byte-identical to admin-web).

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs arch ; echo "exit=$?"
```

Expected: `✔ no dependency violations found (N modules, M dependencies cruised)` with N larger than the baseline `4306 modules, 18828 dependencies` (measured, ~47 s), `exit=0`.

### M.2.5 Grep gates (T5)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && grep -rnE "TENANT_DEFAULT_ID|ADMIN_API_TOKEN|ADMIN_WEB_ORIGIN|ibm-plex" apps/platform-admin/src --include='*.ts' --include='*.tsx' --exclude='*.test.ts' --exclude='*.test.tsx' ; echo "grep-exit=$?"
```

Expected: no matches, `grep-exit=1`.
`rounded-full` is deliberately NOT in this gate: the copied `account-menu.tsx:34` (avatar trigger) and `loading.tsx:13` (spinner) legitimately carry it. The rule is "never on a `Button`" (BRAND_LOCK; enforced for `@platform/ui` by `primitives.test.tsx`): Sol checks that no `<Button className="… rounded-full …">` is _added_ — `account-menu.tsx` passes `rounded-full` to a `Button` today (admin-web `:34`), so keep that one line exactly as the source has it and add no other.
Logical RTL classes: no `ml-`, `mr-`, `pl-`, `pr-`, `left-`, `right-`, `text-left`, `text-right` in new code (measured: zero hits in every admin-web file T5/T6 copies):

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && grep -rnE "(^|[ \"'])(ml|mr|pl|pr)-[0-9]|(^|[ \"'])(left|right)-[0-9]|text-(left|right)" apps/platform-admin/src --include='*.tsx' --exclude='*.test.tsx' ; echo "grep-exit=$?"
```

Expected: no matches (`grep-exit=1`).

### M.2.6 Done when

M.2.1–M.2.5 green · G-LOCK and G-GIT printed clean · coverage not required yet · commit. Opus runs the lint-cap script at the final gate (M.7), not here.

---

## M.3 Task 6 — platform sign-in, session, client, guards (terra; security)

**Pre-conditions:** T5 merged; for the `route-contract` check any `apps/admin/src/http/*-routes.ts` platform routes may not exist yet (T6 does not assert their presence — C6.8).

**Test files (K = 27, of which 1 is T5's `fetch-with-timeout.test.ts` extended)**:

```
src/middleware.test.ts
src/lib/auth/claims.test.ts            src/lib/auth/config.test.ts            src/lib/auth/session.test.ts           src/lib/auth/session-cookie.test.ts
src/lib/auth/safe-return-to.test.ts    src/lib/auth/native.test.ts            src/lib/auth/mfa-cookies.test.ts       src/lib/auth/mfa-verify.test.ts
src/lib/auth/mfa-setup.test.ts         src/lib/auth/code-input.test.ts        src/lib/auth/edge-safety.test.ts       src/lib/auth/current-user.test.ts
src/lib/api/client.test.ts             src/lib/api/route-contract.test.ts     src/lib/client-boundary.test.ts        src/lib/fetch-with-timeout.test.ts
src/components/auth/auth-code-input.test.tsx
src/app/login/native-login-form.test.tsx  src/app/login/page.test.tsx  src/app/login/verify/page.test.tsx  src/app/login/setup/page.test.tsx  src/app/login/setup/setup-at-login.test.tsx
src/app/auth/native-login/route.test.ts   src/app/auth/native-login/verify/route.test.ts   src/app/auth/native-login/setup/routes.test.ts   src/app/logout/route.test.ts
```

### M.3.1 Security matrix tests (run these first; they are the point of the task)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec vitest run src/middleware.test.ts src/lib/auth/claims.test.ts src/lib/auth/session.test.ts src/lib/api/client.test.ts src/app/auth/native-login/route.test.ts src/lib/auth/edge-safety.test.ts --reporter=verbose ; echo "exit=$?"
```

Expected: all pass, `exit=0`. The verbose list must contain a passing test for EACH row (Sol reviews by reading it):

| File                         | Required cases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `middleware.test.ts`         | public paths (`/login`, `/login/verify`, `/login/setup`, `/auth/native-login`, `/auth/native-login/verify`, `/logout`, `/api/healthz`, `/icon.svg`) pass with `jwtVerify` not called · `/signup`, `/forgot-password`, `/consent`, `/accept-invite` are NOT public (redirect to `/login`) · no cookie → 302 `/login?return_to=%2Forders` + cookie cleared · invalid/expired token → same · merchant-tenant staff token → `/login?error=not_platform`, `morbeh_platform_session` cleared (`maxAge: 0`, `httpOnly`, `secure`, `lax`, no domain) · `kind: "customer"` token → same · token missing `tenant_id` → same · platform `viewer` and `operator` → `/forbidden`, cookie kept · platform `admin` → passes · `/forbidden` passes for viewer/operator/admin and redirects a merchant token to login · a token whose role is `admin` but `tenant_id` differs by one character → not_platform · matcher string equals `/((?!_next/static | _next/image | favicon.ico).*)` |
| `claims.test.ts`             | copied cases for `readTokenClaim`/`readRolesClaim`/`readStringClaim` (top level wins, `ext` fallback) + `assessPlatformClaims` for each verdict (`invalid`, `not_platform` ×3 causes, `forbidden_role`, `ok`) + `highestRole` ignores unknown strings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `session.test.ts`            | `null` for: no cookie, `cookies()` throws, bad signature, merchant-tenant token, customer token, platform viewer, platform operator; valid platform admin → `PlatformSession` with `tenantId` = env value; `jwtVerify` called with `issuer`, `audience`, `algorithms: ["ES256"]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `client.test.ts`             | no cookie → `{ outcome: "unauthorized" }` and `fetch` NOT called · present-but-invalid cookie → no fetch · `ADMIN_API_TOKEN` stubbed + no cookie → still no fetch, no `authorization` header · valid session → exactly `x-tenant-id` + `authorization: Bearer <jwt>` · 401/403 → `unauthorized` with `status` · 404 → `not_found` · 503 `{code:"PLATFORM_MODE_OFF"}` (flat) and `{error:{code:…}}` (nested) → `{ outcome:"error", status:503, code:"PLATFORM_MODE_OFF" }` and `isPlatformModeOff` true · network error → `error` with no status · body that fails `isValid` → `error` · **timeout covers the body read** (fake timers, never-ending stream → `error`)                                                                                                                                                                                                                                                                   |
| `native-login/route.test.ts` | success → 303 + `morbeh_platform_session` set with `httpOnly, secure, sameSite=lax, path=/, maxAge=<expiresIn>` and no `Domain` · the only URL fetched is `<runtime>/api/v1/public/auth/staff/login` and `fetch` is NEVER called with a URL containing `merchant` · request header `x-tenant-id` equals `PLATFORM_ADMIN_TENANT_ID` · 401 → `/login?error=invalid` · 429 → `?error=limited` · 5xx/network → `?error=unavailable` · 403 with challenge → 303 `/login/verify` + `morbeh_platform_mfa_challenge` & `morbeh_platform_mfa_via=staff` · 403 with setup challenge → `/login/setup` + `morbeh_platform_mfa_setup` & `…_via` · 403 without challenge → `?error=mfa` · `return_to=https://evil.example` and `//evil.example` → `/`                                                                                                                                                                                                 |
| `edge-safety.test.ts`        | C6.11 assertions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### M.3.2 Remaining T6 tests and the whole package

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec vitest run --maxWorkers=2 --minWorkers=1 ; echo "exit=$?" ; find apps/platform-admin/src -name '*.test.ts' -o -name '*.test.tsx' | wc -l
```

Expected: every file passes; `Test Files  N passed (N)` with N = the `find` count (≥ 46 = T5's 20 + 26 new); `exit=0`. `route-contract.test.ts` passes with zero captured calls (no `lib/api/platform.ts` yet) — it must not be skipped.

### M.3.3 Env-docs check (must print, to stderr)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node scripts/ops/check-env-docs.mjs ; echo "exit=$?"
```

Expected: `check-env-docs: passed — 168 code-required variable(s) all documented, 15 intentional docs-only exception(s) accounted for.` and `exit=0`. (Measured baseline before T6: `166 … 15`. If the number differs, the app reads a variable not in C6.1 — find it, do not allowlist.) Negative check Sol may run: temporarily remove the new `.env.example` block → the script lists `PLATFORM_ADMIN_ORIGIN`, `PLATFORM_ADMIN_TENANT_ID` under "a running process reads but .env.example does not document" and exits 1; restore.

### M.3.4 Runtime classification guard — the `TENANT_DEFAULT_ID` trap (package `@platform/runtime`)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime exec vitest run src/tenant-mode-guard.test.ts ; echo "exit=$?"
```

Expected (measured): `✓ src/tenant-mode-guard.test.ts (16 tests)`, `Test Files  1 passed (1)`, `Tests  16 passed (16)`, `exit=0` — including `classifies every non-comment reference` (~2.3 s). No edit to `apps/runtime` is allowed.

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && grep -rnE "TENANT_DEFAULT_ID|ADMIN_API_TOKEN|HYDRA_|KRATOS_|merchant/login|merchant-signup" apps/platform-admin/src --include='*.ts' --include='*.tsx' --exclude='*.test.ts' --exclude='*.test.tsx' ; echo "grep-exit=$?"
```

Expected: nothing printed, `grep-exit=1` (stricter than the guard: comments count).

### M.3.5 Architecture rules + scratch import probe (procedure in C6.9)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs arch ; echo "exit=$?"
```

Expected: `✔ no dependency violations found (…)`, `exit=0` — with `platform-admin-no-other-apps` and `apps-no-platform-admin` present in `.dependency-cruiser.cjs` (`grep -c "platform-admin-no-other-apps\|apps-no-platform-admin" .dependency-cruiser.cjs` → `2`; the first name also appears inside the second rule's comment? No: each name once → `2`).

Probe (create → run → delete; never staged):

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && printf 'import { wireAdmin } from "../../admin/src/composition";\nexport const probe = wireAdmin;\n' > apps/platform-admin/src/zz-arch-probe.ts && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs arch ; echo "exit=$?" ; rm -f apps/platform-admin/src/zz-arch-probe.ts
```

Expected: output contains `error platform-admin-no-other-apps: apps/platform-admin/src/zz-arch-probe.ts → apps/admin/src/composition.ts`, `x 1 dependency violations (1 errors, 0 warnings)`, **`exit=1`** (non-zero; measured shape in a scratch tree: `exit=3` for three violations).
Reverse probe:

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && printf 'import * as pa from "../../platform-admin/src/lib/i18n";\nexport const probe = pa;\n' > apps/admin/src/zz-arch-probe.ts && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs arch ; echo "exit=$?" ; rm -f apps/admin/src/zz-arch-probe.ts
```

Expected: `error apps-no-platform-admin: apps/admin/src/zz-arch-probe.ts → apps/platform-admin/src/lib/i18n.ts`, `exit=1`. Then re-run `arch` → `exit=0`, and:

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && git status --short apps/ | grep zz-arch-probe ; echo "probe-leftover-exit=$?"
```

Expected: nothing, `probe-leftover-exit=1`.

### M.3.6 Typecheck, lint, format for T6

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin typecheck ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec eslint --max-warnings=0 . ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs exec prettier --check --end-of-line auto "apps/platform-admin/**/*.{ts,tsx,mjs,json,css}" scripts/ops/check-env-docs.mjs .dependency-cruiser.cjs ; echo "exit=$?"
```

Expected: `exit=0` three times; eslint prints nothing (warnings: before 0 / after 0). Mind `@typescript-eslint/require-await` (a warning that counts against the shared cap): no `async` function without an `await` — write `Promise.resolve(...)` instead (plan §2).

### M.3.7 Done when

M.3.1–M.3.6 green; the probe leftover check is clean; G-GIT shows only T6 files (`apps/platform-admin/src/**`, `.env.example`, `scripts/ops/check-env-docs.mjs`, `.dependency-cruiser.cjs`; plus T5's two placeholder pages switched to `getCurrentUser()`); commit.

---

## M.4 Task 7 — overview + merchants list (sonnet; UI)

**Pre-conditions:** T2 (routes) and T6 merged. **Test files (K = 7 new + re-run of 3):**

```
src/lib/api/platform.test.ts                 src/lib/platform/merchant-status.test.ts
src/app/page.test.tsx                        src/app/merchants/page.test.tsx
src/components/merchants/merchants-table.test.tsx   src/components/merchants/merchants-toolbar.test.tsx   src/components/merchants/status-badge.test.tsx
(re-run) src/lib/api/route-contract.test.ts  src/lib/i18n.test.ts   src/lib/client-boundary.test.ts
```

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec vitest run src/lib/api/platform.test.ts src/lib/platform/merchant-status.test.ts src/app/page.test.tsx src/app/merchants/page.test.tsx src/components/merchants/merchants-table.test.tsx src/components/merchants/merchants-toolbar.test.tsx src/components/merchants/status-badge.test.tsx src/lib/api/route-contract.test.ts src/lib/i18n.test.ts src/lib/client-boundary.test.ts --reporter=verbose ; echo "exit=$?"
```

Expected: `Test Files  10 passed (10)`, no failures, `exit=0`. Required cases:

| File                       | Cases                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `platform.test.ts`         | `getOverview` and `listMerchants` call exactly `GET /api/v1/platform/overview` and `GET /api/v1/platform/merchants?…` (query built with `URLSearchParams`; `q` trimmed and omitted when empty; `limit` omitted unless set); validators accept the C2 DTOs and reject a missing count / wrong status string; `PLATFORM_MODE_OFF` passes through `isPlatformModeOff`                                           |
| `route-contract.test.ts`   | `EXPECTED_CALLS` = `["GET /api/v1/platform/overview", "GET /api/v1/platform/merchants"]` all captured and each matches a real `defineRoute`; AND `loadRealRoutes()` contains a path starting `/platform/` (assertion added now that T2 is merged)                                                                                                                                                            |
| `page.test.tsx` (overview) | three status counts + total from the DTO (Intl digits in `ar`), newest 5 as links to `/merchants/<id>`; `PLATFORM_MODE_OFF` → mode-off panel and NO digits from any count; 500/network → error panel with "Try again"; 401/403 → "no access" panel; names/slugs inside `<bdi dir="auto">`                                                                                                                    |
| `merchants/page.test.tsx`  | search form is a GET form (`method="get"`, no client fetch) with `q` and `status`; columns name (bdi) / slug / owner email / status badge / created date in UTC with "UTC"; page 1 + no filters + zero rows → "no merchants yet"; filters + zero rows → "no match"; later page (`after` set) + zero rows → keeps the table frame and an enabled Previous; `stack` handling per C7.5; mode-off, error + retry |
| `merchant-status.test.ts`  | exports client-safe `MERCHANT_STATUSES = ["active","suspended","cancelled"]` and a label key per status in both locales; no import of `@/lib/api/*` (client boundary)                                                                                                                                                                                                                                        |
| components                 | `StatusBadge` variants: active→`success`, suspended→`warning`, cancelled→`destructive`; table has `aria-label`; toolbar select is `NativeSelect`                                                                                                                                                                                                                                                             |

Then the whole package, typecheck, lint, format and arch exactly as M.3.2 / M.3.6 / M.3.5 (first command only: no probe):

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec vitest run --maxWorkers=2 --minWorkers=1 ; echo "exit=$?" ; timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin typecheck ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec eslint --max-warnings=0 . ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs exec prettier --check --end-of-line auto "apps/platform-admin/**/*.{ts,tsx,mjs,json,css}" ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs arch ; echo "exit=$?"
```

Expected: five `exit=0`; `Test Files N passed (N)` equals `find … | wc -l`. Grep gates M.2.5 (both) re-run → nothing. Honesty gate: `grep -rnE "mrr|health ?score|churn|sample|demo|lorem|placeholder" apps/platform-admin/src --include='*.ts' --include='*.tsx' --exclude='*.test.ts' --exclude='*.test.tsx' -i` → no match that renders a figure (a `placeholder=` HTML attribute on the search input is the only expected hit; list it in the report).

---

## M.5 Task 8 — Merchant 360 page (sonnet; UI)

**Pre-conditions:** T4 (route) and T7 merged. **Test files (K = 7 new + re-run of 3):**

```
src/lib/api/platform.test.ts (extended: getMerchant360)
src/app/merchants/[merchantId]/page.test.tsx
src/components/merchant-360/profile-card.test.tsx   src/components/merchant-360/facts-grid.test.tsx   src/components/merchant-360/setup-progress.test.tsx
src/components/merchant-360/domains-list.test.tsx   src/components/merchant-360/fact-value.test.tsx
(re-run) src/lib/api/route-contract.test.ts   src/lib/i18n.test.ts   src/lib/client-boundary.test.ts
```

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec vitest run src/lib/api/platform.test.ts 'src/app/merchants/[merchantId]/page.test.tsx' src/components/merchant-360/profile-card.test.tsx src/components/merchant-360/facts-grid.test.tsx src/components/merchant-360/setup-progress.test.tsx src/components/merchant-360/domains-list.test.tsx src/components/merchant-360/fact-value.test.tsx src/lib/api/route-contract.test.ts src/lib/i18n.test.ts src/lib/client-boundary.test.ts --reporter=verbose ; echo "exit=$?"
```

Expected: `Test Files  10 passed (10)`, `exit=0`. Required cases: every fact kind renders `ok` value, `ok` with `null` (the per-fact label from C3: "unknown"/"no orders yet"), and each `unavailable` reason label via `Unavailable` — **never the digit `0` for a missing value**; 404 → `notFound()` (the T5 not-found page); `PLATFORM_MODE_OFF` → mode-off panel; 5xx/network → error + Try again; domains list marks primary and verified (text, not colour alone); setup progress shows "n of m" with `unknown` steps excluded from m and listed as "not tracked"; labels exist verbatim in en: "orders placed (all time, includes cancelled)" and "payment methods enabled (not verified)"; owner email present, no other staff email rendered; `route-contract` `EXPECTED_CALLS` now also contains `"GET /api/v1/platform/merchants/PARAM"`, matched by a real route; merchant name, slug and domains in `<bdi dir="auto">`.
Then whole package + typecheck + lint + prettier + arch as in M.4's second block. Expected five `exit=0`.

---

## M.6 Task 9 — infra files + docs (terra)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime exec vitest run src/railway-config.test.ts src/tenant-mode-guard.test.ts ; echo "exit=$?"
```

Expected (measured on the unmodified tree): `✓ src/railway-config.test.ts (13 tests)`, `✓ src/tenant-mode-guard.test.ts (16 tests)`, `Test Files  2 passed (2)`, `Tests  29 passed (29)`, `exit=0`. With the optional parallel assertions of `infra.md` §I.3: `railway-config.test.ts (16 tests)`, `Tests  32 passed (32)`. The new Dockerfile is scanned by the "no `RUN --mount=type=cache`" loop (`railway-config.test.ts:118-131`) — the pass proves it carries none.

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node scripts/ops/check-env-docs.mjs ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs exec prettier --check --end-of-line auto infrastructure/railway/README.md infrastructure/railway/platform-admin.railway.json docs/DECISIONS.md docs/KNOWN_GAPS.md docs/architecture/23-platform-gap-register.md docs/plans/README.md docs/plans/phase-7/WP-15-platform-control-plane.md ; echo "exit=$?" ; node -e "JSON.parse(require('fs').readFileSync('infrastructure/railway/platform-admin.railway.json','utf8')); console.log('railway json: valid')"
```

Expected: `check-env-docs: passed — 168 … 15 …` (unchanged from T6) and `exit=0`; prettier `All matched files use Prettier code style!` `exit=0` (if the README table is not re-padded, `prettier --write --end-of-line auto` that file and re-check); `railway json: valid`. (`Dockerfile` has no formatter; `docker build` is not run.)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && grep -nE "^### D-073" docs/DECISIONS.md ; grep -cE "^\| G-(149|150|151) " docs/KNOWN_GAPS.md docs/architecture/23-platform-gap-register.md ; grep -n "platform-admin" infrastructure/railway/README.md | head -3 ; test ! -e railway.json && test ! -e railway.toml && echo "no root railway config"
```

Expected: one `### D-073` line; `docs/KNOWN_GAPS.md:3` and `docs/architecture/23-platform-gap-register.md:3`; README lines naming `platform-admin` (service row and §4j); `no root railway config`.
Cross-check the doc facts against code (Opus/Sol): every variable in README §4j appears in `.env.example` (`grep -c "PLATFORM_ADMIN_TENANT_ID\|PLATFORM_ADMIN_ORIGIN" .env.example` → `≥ 2`); the Dockerfile `ENV PORT` equals the `next start --port` of `package.json` (both `3300`); the railway json `startCommand` equals the Dockerfile `CMD`.

G-GIT as M.1: only `infrastructure/**`, `docs/DECISIONS.md`, `docs/KNOWN_GAPS.md`, `docs/architecture/23-platform-gap-register.md`, `docs/plans/**` staged.

---

## M.7 FINAL GATE (Opus, on the integrated branch; everything T1–T9)

Run in this order; stop at the first red. Heavy suites are run once, here, with the worker flags.

**F1 — whole-branch hygiene**

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && git diff --name-only 1cf80f9c -- apps/admin-web packages/ui packages/design .github/CODEOWNERS docs/ui/BRAND_LOCK.md AGENTS.md packages/db/prisma ; echo "locked-or-migration-diff-exit=$?" ; git diff --name-only --diff-filter=AM 1cf80f9c | grep -E '(^|/)\.env|\.(ya?ml|json|Dockerfile)$' | xargs -r grep -nE "TENANT_MODE=multi|TENANT_MODE: *\"?multi" ; echo "multi-mode-exit=$?"
```

Expected: nothing printed (no locked file touched, **no migration**), then `multi-mode-exit=1` — no env file, manifest, workflow or Dockerfile touched by the branch sets `TENANT_MODE` to `multi` (plan §2 Database). Test code (T4's multi-tenant e2e harness builds its own config object) and markdown prose are deliberately outside this grep.

**F2 — platform-admin: full suite with coverage, typecheck, lint, format**

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec vitest run --maxWorkers=2 --minWorkers=1 --coverage ; echo "exit=$?"
```

Expected: every file passes, coverage table printed, `exit=0`. First run: read the `All files` line; Opus sets `thresholds` in `apps/platform-admin/vitest.config.ts` to `floor(measured) − 2` per metric (C7.2) in a final commit, re-runs, and `exit=0` with `ERROR: Coverage for … does not meet global threshold` absent.

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin typecheck ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter platform-admin exec eslint --max-warnings=0 . ; echo "exit=$?"
```

Expected: `exit=0`, `exit=0`.

**F3 — backend suites and typechecks (T1–T4 files are named in `matrix-backend.md`; the whole packages run here)**

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && timeout 1500 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run --maxWorkers=2 --minWorkers=1 ; echo "exit=$?"
```

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/tenancy exec vitest run --maxWorkers=2 --minWorkers=1 ; echo "exit=$?"
```

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && timeout 1700 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime exec vitest run --maxWorkers=2 --minWorkers=1 ; echo "exit=$?"
```

Expected for each: `failed` absent, `exit=0`. Database-gated suites (`DATABASE_URL_TEST`) show as skipped locally (the T3 integration file runs in CI's db-integration job; its test count must be confirmed in that log — plan §5). This is the one place a "skipped" count is acceptable, and only for files that start with a `DATABASE_URL_TEST` guard; list them in the report.
Named checks inside those runs that must be individually green (run them alone first if a full run is red):

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/runtime exec vitest run src/tenant-mode-guard.test.ts src/railway-config.test.ts src/multi-tenant-boot.e2e.test.ts ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/db exec vitest run src/prisma-tenant-where.guard.test.ts ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/tenant-mode-guard.test.ts ; echo "exit=$?"
```

Expected `exit=0` ×3 (the runtime guard prints 16 + 13 tests as in M.6; the where-guard runs the exported scanner over the real tree — the CLI `scripts/dev/check-prisma-tenant-where.mjs` is silent on Windows and must not be used as evidence).

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && for p in @platform/admin @platform/tenancy @platform/runtime platform-admin; do echo "== $p"; timeout 900 node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter $p typecheck ; echo "exit=$?"; done
```

Expected: four `exit=0`, no `error TS`.

**F4 — repo-wide fitness functions**

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node scripts/ops/check-env-docs.mjs ; echo "exit=$?" ; node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs arch ; echo "exit=$?"
```

Expected: `check-env-docs: passed — 168 code-required variable(s) all documented, 15 intentional docs-only exception(s) accounted for.` / `✔ no dependency violations found (… modules …)` / `exit=0` ×2. (If T1–T4 added env reads the 168 may be higher; any other difference is a bug.)

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs exec prettier --check --end-of-line auto "apps/platform-admin/**/*.{ts,tsx,mjs,json,css}" "apps/admin/src/**/*.ts" "services/tenancy/src/**/*.ts" scripts/ops/check-env-docs.mjs .dependency-cruiser.cjs infrastructure/railway/README.md infrastructure/railway/platform-admin.railway.json docs/DECISIONS.md docs/KNOWN_GAPS.md docs/architecture/23-platform-gap-register.md docs/plans/README.md docs/plans/phase-7/WP-15-platform-control-plane.md docs/superpowers/plans/pa/*.md docs/superpowers/plans/pa/contracts-app/*.md ; echo "exit=$?"
```

Expected: `All matched files use Prettier code style!`, `exit=0`. (The two glob patterns over `apps/admin` and `services/tenancy` check files the backend tasks edited; pre-existing ones pass with `--end-of-line auto`.)

**F5 — lint cap (Opus only; slow; spawns `turbo run lint --continue --force` over the monorepo)**

```bash
export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node scripts/ops/check-lint-warnings.mjs ; echo "exit=$?"
```

Expected last lines: `check-lint-warnings: 0 error(s), W warning(s) (cap: 473).` and `check-lint-warnings: passed.`, `exit=0`, with `W` ≤ the number Opus recorded on the clean base before T1 (this branch must not raise it; `platform-admin` and the new backend files contribute 0). `MAX_WARNINGS` is never edited.

**F6 — CI-only checks (cannot run locally)**: push the draft PR (Opus); in the `verify` job confirm green: Install (`--frozen-lockfile` with the `apps/platform-admin` importer), env docs, lint cap, typecheck, **Build (`next build` of `platform-admin`: standalone output at `apps/platform-admin/.next/standalone/apps/platform-admin/server.js`)**, test, coverage gate (platform-admin thresholds from F2), arch, audit; and the db-integration job's log shows the T3 gated file's test count. Also confirm the Docker image builds on Railway/`docker build -f infrastructure/docker/platform-admin.Dockerfile .` when the owner creates the service (§7 of the plan).

**F7 — definition of done (plan §5)**: Sol `SPEC: COMPLIANT` + `QUALITY: APPROVED` for T1–T9; whole-branch Sol review lines "safe to deploy with platform-admin NOT deployed and TENANT_MODE=single: YES" and "no migration: YES"; F1–F5 green; CI (F6) green.

## M.8 Quick map: which command proves which plan clause

| Plan clause                                                                                                          | Proof                                                                |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| OD-10 sign-in is staff-only, platform tenant, role admin                                                             | M.3.1 `middleware`, `claims`, `session`, `native-login/route` tables |
| OD-11 no `TENANT_DEFAULT_ID` literal                                                                                 | M.3.4 guard test + grep                                              |
| OD-12 client: no service-token fallback, invalid cookie ⇒ no request, `status`/`code` on errors, timeout covers body | M.3.1 `client.test.ts`                                               |
| OD-13 brand lock                                                                                                     | M.2.1, M.2.2, G-LOCK                                                 |
| OD-14 port 3300, Dockerfile, health `/api/healthz`                                                                   | M.6 (`ENV PORT`, `CMD`, railway json) + F6 build                     |
| OD-15 dependency direction                                                                                           | M.3.5 rules + probes                                                 |
| OD-16 no migration                                                                                                   | F1 `packages/db/prisma` diff empty                                   |
| §2 "no async function without await", zero new warnings                                                              | `eslint --max-warnings=0 .` in every task + F5                       |
| §2 "logical RTL classes", `<bdi dir="auto">`                                                                         | M.2.5 grep + T7/T8 required cases                                    |

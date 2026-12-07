# Open questions and contradictions — app half (C6, C7, infra, matrix-app)

Where the code contradicts the plan/survey, or a design choice is needed. Each: evidence (file:line), the choice made in `c6.md`/`c7.md`/`infra.md`/`matrix-app.md`, and the recommended answer. Ordered by impact. **Q1–Q5 change what implementers write; Opus should rule on them before dispatching T5/T6.**

| #   | Topic                                                                            | Needs ruling?                      |
| --- | -------------------------------------------------------------------------------- | ---------------------------------- |
| Q1  | `ApiResult` shape: `outcome`, not `{ ok:false }`                                 | yes (changes T6/T7/T8 test shapes) |
| Q2  | T6's file list is incomplete / wrong in four places                              | yes (amend plan)                   |
| Q3  | Pin `algorithms: ["ES256"]` in `jwtVerify`                                       | small                              |
| Q4  | `/forbidden` cannot use the shell for platform viewers/operators                 | yes                                |
| Q5  | T5 pages need a user before T6 provides `getCurrentUser`                         | yes (sequencing)                   |
| Q6  | App reads no `COOKIE_DOMAIN` / `COOKIE_SAME_SITE` / `AUTH_MODE`                  | accept                             |
| Q7  | Cursor charset must not contain `,` (the `stack` param)                          | backend C2                         |
| Q8  | `PLATFORM_MODE_OFF` must be in the response BODY `code`                          | backend C1                         |
| Q9  | `/icon.svg` exact-public in middleware                                           | small                              |
| Q10 | A distinct `limited` login error (429)                                           | small                              |
| Q11 | Coverage thresholds for the new app                                              | Opus at final gate                 |
| Q12 | D-073 / G-149 numbering, and the master gap ledger                               | accept                             |
| Q13 | Extend `railway-config.test.ts` for the new files                                | yes (touches a runtime test)       |
| Q14 | Production `AUTH_MODE` is not documented as native                               | owner (release)                    |
| Q15 | Platform staff invite/reset links point at admin-web                             | PA-3                               |
| Q16 | `production-check.mjs` has no platform-admin contract                            | later                              |
| Q17 | CRLF working tree vs LF index; `prettier` needs `--end-of-line auto`             | accept                             |
| Q18 | Single-mode / mis-set tenant: who can pass the app gate                          | document                           |
| Q19 | `route-contract` text-scan needs literal `defineRoute({ … })` per platform route | backend                            |
| Q20 | Survey corrections that must not be followed                                     | info                               |

---

**Q1 — `ApiResult` discriminant is `outcome`.**
The brief and plan T6 write `{ ok:false, status, code }`; the real client is `outcome: "ok" | "unauthorized" | "not_found" | "error"` (`apps/admin-web/src/lib/api/client.ts:31-46`), and it **already** has optional `status` and `code` on the `error` variant (`:40-46`, set at `:171-176`), so OD-12's stated need ("carries optional status and code") needs no new field. The copied `route-contract.test.ts` mock returns `{ outcome: "error", message: "mocked" }` (`route-contract.test.ts` mock block), and every admin-web page maps `outcome`.
Choice (C6.8): keep `outcome`; add `isPlatformModeOff(result)` = `error && status 503 && code "PLATFORM_MODE_OFF"`; 401/403 → `unauthorized` now always carries `status`.
**Recommend:** read plan T6's `{ ok:false, status, code }` as shorthand for `{ outcome:"error", status, code }` and say so in the plan.

**Q2 — T6 file list vs the code.**
(a) `lib/auth/setup-routes.ts` is required — both `app/auth/native-login/setup/{start,confirm}/route.ts` import it (`start/route.ts:4`) — yet survey `zz` (a) says "Do NOT copy". (b) `lib/auth/mfa-setup.ts` and `lib/staff/two-step.ts` symbols (`isTwoStepSetup`, `isBackupCodesBody`, `TwoStepSetup`, `groupManualKey`: `two-step.ts:25-29,86-112`) are needed by the setup flow but absent from T6's list; `two-step.ts` itself imports the merchant `Dictionary` (`:1`) so it is not copyable whole → `lib/auth/two-step-setup.ts` (C6.6). (c) `components/auth/{auth-code-input,backup-codes-block,setup-key-block}.tsx` are imported by `verify-code-form.tsx:6` and `setup-at-login.tsx:6-8`. (d) `lib/auth/config.ts` is new (survey said "A": it only exports Hydra/Kratos config, `config.ts:21-43`), and `route-contract.test.ts` is **not** a verbatim copy: it hard-codes `> 20` files / `> 50` captures (`route-contract.test.ts:220,250`) and three admin-web-only `describe`s (`:270,320,348`), so the copy fails in a small app (C6.8). (e) `lib/client-boundary.test.ts` (admin-web `lib/client-boundary.test.ts`) is the guard behind plan §2 "use client files import @/lib/api with import type only" — add it.
**Recommend:** amend T6's file list with exactly these; reflected in `c6.md`/`c7.md` copy map rows 33-41.

**Q3 — Pin the JWT algorithm.**
admin-web's `jwtVerify(token, jwks, { issuer, audience })` (`middleware.ts:220-223`, `session.ts:53-56`) accepts any algorithm the JWKS key allows (needed for Ory/RS256). The platform app is native-only and the runtime signs ES256 only (`packages/auth/src/native-token-issuer.ts:107`, `alg: "ES256"`).
**Recommend:** add `algorithms: ["ES256"]` in both places (in C6.4/C6.5). Costs nothing; tests mock `jose`. If Opus prefers zero deviation, delete the option and the matching assertion in `session.test.ts` (M.3.1).

**Q4 — `/forbidden` for platform viewer/operator.**
Plan T6: "platform viewer/operator → /forbidden". But OD-10 also says `readSession()` requires role `admin`, so for that token `readSession()` is `null`; admin-web's forbidden page renders `AppShell` and calls `getCurrentUser()` (`app/forbidden/page.tsx:18`), which does `redirect("/login")` on null (`lib/auth/current-user.ts`, `session === null` branch) — the denied user would land on a login form while holding a valid cookie.
**Recommend (done in c7 row 12):** `/forbidden` is shell-less (centered `Card`, `t.forbidden.*`, a sign-out `<a href="/logout">`), exempt from the role check and still tenant/kind-gated by the middleware. PA-3 (platform roles) revisits.

**Q5 — T5 vs T6 sequencing.**
T5 builds `/` and `/merchants` "shell + a heading" and `not-found.tsx`; `AppShell` needs a `user` and admin-web's pages/not-found get it from `getCurrentUser()` (`app/not-found.tsx:21`), a T6 file (plan T6 list). T5 cannot import it.
**Recommend (c7 rows 10, 41b):** T5 `not-found.tsx` is shell-less; T5's two pages pass an inert constant `{ name: "—", role: "—", initials: "·" }` (no fake identity) and **T6 swaps them to `await getCurrentUser()`** — add `src/app/page.tsx` and `src/app/merchants/page.tsx` to T6's file list. Alternative: move `current-user.ts` into T5 (it needs `readSession`, so T5 would need the whole session stack — worse).

**Q6 — Env knobs deliberately not read.**
OD-10 says "same flags as admin-web". admin-web reads `COOKIE_SAME_SITE` (`config.ts:34`) and `COOKIE_DOMAIN` (`config.ts:33`) and gates on `AUTH_MODE` (`native.ts:11-13`). The platform app hard-codes `sameSite: "lax"` (admin-web's default) and no `domain`, and does not read `AUTH_MODE`. Effect: a mis-set `COOKIE_DOMAIN` can never widen the platform session; fewer variables in `.env.example`/README; with the runtime in `ory` mode the staff-login route is not configured and the form shows `?error=unavailable`.
**Recommend:** accept (C6.1). The flags are byte-for-byte admin-web's default flags.

**Q7 — Cursor charset.**
The shared pagination stores earlier cursors comma-joined in `stack` (`apps/admin-web/src/components/orders/orders-pagination.tsx:31,37`). A cursor containing `,` corrupts "Previous". Backend C2 (cursor encoding, plan T2 / OD-8) must specify an alphabet without `,` (base64url is fine) and must make an invalid/forged `after` a 422 (not a 500).
**Recommend:** add one sentence to C2: "cursor = base64url, no padding".

**Q8 — Mode-off signalling.**
OD-2 says "503 `UNAVAILABLE`, code `PLATFORM_MODE_OFF`". The HTTP layer maps error kinds to codes (`packages/http/src/error-mapping.ts:20` `UNAVAILABLE: 503`) and generic 503 bodies carry `code: "UNAVAILABLE"` (`packages/http/src/server.ts:383,522`). The app detects the state by `status === 503 && code === "PLATFORM_MODE_OFF"` read from either envelope shape (flat or nested; `client.ts:164-170`).
**Recommend:** C1 must pin the response BODY — `{ code: "PLATFORM_MODE_OFF", message, retryable: false }` (or nested) — not just the error class. If C1 emits `code: "UNAVAILABLE"` and puts `PLATFORM_MODE_OFF` elsewhere, `isPlatformModeOff` and the T7/T8 mode-off tests change.

**Q9 — `/icon.svg` and the gate.**
admin-web's matcher excludes only `_next/static`, `_next/image`, `favicon.ico` (`middleware.ts:313-315`); `/icon.svg` (Next's metadata icon route) falls into the auth gate, so the favicon on `/login` redirects to the login HTML. Free fix: an exact-match public entry (C6.5 `PUBLIC_EXACT`). It adds no authenticated surface (the file is public brand art).
**Recommend:** accept; if declined, delete `"/icon.svg"` and its middleware test row.

**Q10 — Distinct "too many attempts".**
admin-web's `exchangePassword` maps 429 to `unavailable` (`lib/auth/native.ts:62`, `!response.ok`), so a locked-out admin reads "temporarily unavailable". The runtime's rate limit is 10 attempts / 15 min per tenant+email (`public-staff-auth-routes.ts:42-43,71-90`) and answers flat `RATE_LIMITED` + `retry-after`. C6.6 adds `reason: "limited"` → `/login?error=limited`. The brief listed "locked" as a login error.
**Recommend:** accept (one branch + one test).

**Q11 — Coverage thresholds.**
`ci.yml` runs `pnpm test:coverage` for every package (the `Coverage gate` step); each `vitest.config.ts` carries thresholds (admin-web: 29/29/57/70 "a regression floor", `vitest.config.ts:21-26`). `zz` suggested "e.g. 80" without data. An unmeasured 80 would redden CI; a copied 29 is meaningless.
**Recommend:** provisional 60/60/60/60 in T5; Opus measures after T8 (matrix F2) and sets `floor(measured) − 2`.

**Q12 — Numbering.**
`docs/DECISIONS.md` ends at `### D-072` (`:488`); no branch ever added `### D-073` (`git log --all -S`), so **D-073**. `docs/archive/phase-a28-stash-review/*` cite D-077…D-082 for stash content that is not on `main` — if that stash is recovered, its numbers collide with whatever lands later; not a blocker now. `docs/KNOWN_GAPS.md` ends at `G-148` (`:128`) → **G-149…G-151**. The file's header (`:3-5`) says to update BOTH it and `docs/architecture/23-platform-gap-register.md` (G-148 row at `:206`); T9's file list names only `KNOWN_GAPS.md`.
**Recommend:** add the ledger rows too (infra.md I.6). The plan's "KNOWN_GAPS G-56" reference (`KNOWN_GAPS.md:44`) stays untouched.

**Q13 — Parallel assertions for the new Railway files.**
`railway-config.test.ts` already scans every `*.Dockerfile` for a cache mount (`:118-131`) so the new Dockerfile is covered for that one rule, but nothing asserts its `CMD`, `ENV PORT`, JSON pointer or README row (`:142-165` do it for admin-web/storefront only; survey `zz` (c) #11 says it "can gain a parallel assertion"). T9's file list does not include the test.
**Recommend:** add the three `it`s in infra.md I.3 (16 tests instead of 13). They are the only automated proof that the three files agree.

**Q14 — Production auth mode.**
Railway README §4a describes Ory Network as the documented setup (`:239-262`) and §4b says native is "an alternative to Ory, off by default" with `AUTH_MODE=ory` as rollback (`:294-346`); runtime default is `ory` (`apps/runtime/src/config.ts:87`). The platform app only works with `AUTH_MODE=native` (it never calls Ory). If production is still `ory`, enabling native flips merchant login for admin-web too (runtime-wide switch).
**Recommend:** keep as owner step in plan §7, and make it explicit in the release ask: "turn on native auth for the whole deployment, or run a second runtime for the platform" — the first is the only supported path in PA-1.

**Q15 — Staff invite/reset links.**
`ADMIN_PUBLIC_URL` is one URL, admin-web's (`apps/runtime/src/config.ts:117-118`); platform-staff reset/invitation emails link to admin-web `/reset-password`, `/accept-invite`. PA-1 ships no such pages (not even public prefixes). README §4j documents the workaround (bootstrap owner + invite from admin-web signed in to the platform tenant).
**Recommend:** keep as the PA-3 item the plan already records.

**Q16 — `scripts/ops/production-check.mjs`** validates admin-web's env contract (`:131` ff). Not extended for the new app in PA-1.
**Recommend:** follow-up with PA-2; `.env.example` + README §4j + `check-env-docs` cover the contract meanwhile.

**Q17 — CRLF.**
`git ls-files --eol` → `i/lf w/crlf` for all admin-web files (`core.autocrlf=true`); `@platform/prettier-config` has `endOfLine: "lf"`. Consequences: (a) the "byte-identical" lock check must ignore CR (matrix M.2.2 uses `tr -d '\r'`; implementers should `cp` locked files, not retype them); (b) `prettier --check` fails on every CRLF file unless `--end-of-line auto` (measured: 8 pre-existing files `[warn]` without it, all pass with it); (c) git prints "LF will be replaced by CRLF" warnings — harmless.
**Recommend:** accept; the matrix already uses the flag.

**Q18 — Who passes the app gate.**
Acceptance = `kind staff` ∧ `tenant_id == PLATFORM_ADMIN_TENANT_ID` ∧ role `admin`. In `TENANT_MODE=single` the "platform tenant" is the lone store's tenant: its admin passes the gate and sees only the mode-off panel (routes refuse with 503 before reading — OD-2). If `PLATFORM_ADMIN_TENANT_ID` were mis-set to a merchant's tenant id in multi mode, that merchant's admin would pass the app gate, but every `/platform/*` route still refuses (strict pin, 403) — the app gate is defence in depth, the route pin is the control.
**Recommend:** keep; stated in the README §4j line "must equal the API's `TENANT_DEFAULT_ID`".

**Q19 — Text-scanned routes.**
`route-contract.test.ts` finds routes by scanning `apps/admin/src/http/*-routes.ts` for literal `defineRoute({ … method: "GET", path: "/platform/…", version: 1 … })` (`extractRoutesFromFile` in the copy). If T1/T2/T4 generate platform routes through a map/spread helper, the scan finds none and T7's added assertion ("a real route starts with `/platform/`") fails.
**Recommend:** C1/C2 should require each platform route to be a literal `defineRoute({…})` inside a file named `platform-*-routes.ts` (wrapping with `platformOnlyStrict(routes, id)` is fine).

**Q20 — Survey statements NOT to follow** (all corrected in the appendix): `next-themes` "keep" (no source import; C7.1) · `route-contract.test.ts` "C" (C6.8) · `setup-routes.ts` "do not copy" (C6.12) · `layout.tsx` "locked" (only 3 lines differ; C7.7) · ports "3200" (collector; 3300 used) · `format.ts` "check what it imports" (it imports `./products/money`; C7.4 writes a new one) · "app-shell: remove … keep `CurrentUser` type" (the shell must also drop its `async`, which would be a `require-await` warning; C7.6) · "`.env.example` add `PLATFORM_ADMIN_ORIGIN`, `PLATFORM_ADMIN_TENANT_ID`, cookie notes" (no cookie variables are read; C6.1).

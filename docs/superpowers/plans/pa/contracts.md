# PA-1 contracts appendix — index and Opus rulings (binding)

This file binds the section files below into the PA-1 plan (`2026-12-07-platform-admin-pa1.md`). A task's text +
its sections here + the rulings in §R are ONE spec. **Precedence when they disagree:** §R rulings > section files >
plan task text > surveys.

| Section                                                                     | File                                                                           | Tasks                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------- |
| C1 strict pin, `/platform` registry, KPI route removal                      | `contracts-backend/c1.md`                                                      | T1                                |
| C2 tenancy search, overview, merchant routes, DTOs, cursor, permission      | `contracts-backend/c2.md`                                                      | T2 (T4 uses `getMerchantProfile`) |
| C3 `Fact<T>`, reasons, `MerchantFacts`, null semantics, label keys          | `contracts-backend/c3.md`                                                      | T3, T4, T8                        |
| C4 per-merchant facts SQL, indexes, mapping, tests                          | `contracts-backend/c4.md`                                                      | T3                                |
| C5 setup progress, 360 DTO + assembler, composition, e2e harness            | `contracts-backend/c5.md`                                                      | T4                                |
| C6 session, sign-in, middleware, API client, env, depcruise                 | `contracts-app/c6.md`                                                          | T6                                |
| C7 package.json, scaffold, shell, UI primitives, brand lock, i18n, copy map | `contracts-app/c7.md`                                                          | T5, T7, T8                        |
| Infra: Dockerfile, Railway json, README, D-/G- numbers                      | `contracts-app/infra.md`                                                       | T9                                |
| Open questions (raised by the drafting agents)                              | `contracts-backend/00-open-questions.md`, `contracts-app/00-open-questions.md` | —                                 |

Verification commands: `verification-matrix.md`.

## R. Opus rulings on the open questions (2026-12-07)

Backend (`contracts-backend/00-open-questions.md`):

- **OQ-1 ACCEPT.** The strict pin RETURNS the frozen `PLATFORM_MODE_OFF_RESPONSE` (status 503, flat body
  `{ code: "PLATFORM_MODE_OFF", message, retryable: false, fields: [] }`) when the platform id is `undefined`; it
  THROWS `AuthorizationError` (403) on a tenant mismatch. No edit to `packages/http` or `packages/utils`.
- **OQ-2 ACCEPT.** The wire envelope is flat. Tests and the app client read `body.code` first, `body.error?.code`
  second. Everywhere the plan writes `{error:{code}}`, read the flat shape.
- **OQ-3 ACCEPT.** T1 removes route file + controller + composition field/wiring only. `services/platform-console`
  and the `apps/admin` → package dependency stay until PA-2.
- **OQ-4 ACCEPT, with a label rule.** Owner = earliest staff-directory row (`created_at ASC, email ASC`). The UI
  labels it **"Account holder (earliest staff account)"** / **"صاحب الحساب (أقدم حساب موظف)"**, never just "owner",
  because no column records ownership.
- **OQ-5, OQ-6 ACCEPT.** `siteType` is fact 13; unreadable site type ⇒ no setup steps (`0/0`, a "setup not
  tracked" line), never a guessed layout.
- **OQ-7 ACCEPT.** T3 adds exactly one export line for `FIRST_ORDER_NUMBER` to `services/orders/src/index.ts` and
  adds that file to its file list. No other edit in `services/orders`.
- **OQ-8 ACCEPT.** New controller `platform-merchant-360.admin-controller.ts`; ports are closures (no
  construction-time tenant field).
- **OQ-9 OVERRIDE (small).** Before the Prisma `contains`, escape `\`, `%` and `_` in `q` (prefix each with `\`) so
  user input is matched literally; add a test row: `q = "50%"` matches the name `"50% off"` and not `"50 off"`, and
  the recorded Prisma arg is `"50\\%"`. If Prisma's `contains` already escapes these on this version (verify in the
  installed `@prisma/client` by a recorded-arg + gated integration assertion), drop the manual escaping and keep the
  test. No index; revisit at ~10k merchants.
- **OQ-10, OQ-11 ACCEPT.** The where-guard gate is the exported scanner, expected
  `{"violations":[],"stale":[],"open":[]}`. Formatting is enforced by the pre-commit hook; `prettier --check` runs
  with `--end-of-line auto`. The red Windows guard test is noted in the PR, not fixed in PA-1.
- **OQ-12 ACCEPT.** The app contracts own the message catalogue; C3's key names are the default.
- **OQ-13, OQ-14 ACCEPT.** Both gates on every `/platform/*` route: `permission: "platform:read"` AND
  `platformOnlyStrict`. `platformOperatorOnly` is untouched.
- **OQ-15 ACCEPT.** `customDomainVerified` is derived in the assembler from the domains read.
- **OQ-16 ACCEPT.** Tenancy Prisma reads pin `tenantId: this.deps.tenantId` (platform scope), like `list()`.
- **OQ-17 ACCEPT.** Null last sign-in renders "No sign-in record found", never "Never".
- **OQ-18 ACCEPT.** A counter/order mismatch makes `lastOrderAt` `unavailable/read_failed`, never a wrong date.
- **OQ-19, OQ-20, OQ-21 ACCEPT.**

App (`contracts-app/00-open-questions.md`):

- **Q1 ACCEPT.** `ApiResult` keeps admin-web's `outcome` discriminant. Plan text `{ ok:false, status, code }` means
  `{ outcome: "error", status, code }`. Mode-off detection = `isPlatformModeOff(result)`: `outcome === "error" &&
status === 503 && code === "PLATFORM_MODE_OFF"`.
- **Q2 ACCEPT.** T6's file list is amended to C6's list: add `lib/auth/setup-routes.ts`, `lib/auth/mfa-setup.ts`,
  `lib/auth/two-step-setup.ts` (trimmed, no merchant `Dictionary`), `components/auth/{auth-code-input,
backup-codes-block,setup-key-block}.tsx`, `lib/client-boundary.test.ts`, and `src/app/page.tsx` +
  `src/app/merchants/page.tsx` (Q5 swap). `route-contract.test.ts` is an ADAPTED copy per C6.8 (thresholds and
  admin-web-only describes removed), not verbatim.
- **Q3 ACCEPT.** `algorithms: ["ES256"]` in both `jwtVerify` calls.
- **Q4 ACCEPT.** `/forbidden` is shell-less, exempt from the role check, still kind/tenant-gated.
- **Q5 ACCEPT.** T5 pages and `not-found.tsx` use no user (inert constant `{ name: "—", role: "—", initials: "·" }`
  for the shell in T5 only); T6 swaps the two pages to `await getCurrentUser()`.
- **Q6 ACCEPT.** No `COOKIE_DOMAIN`, `COOKIE_SAME_SITE` or `AUTH_MODE` reads; host-only cookie, `sameSite: "lax"`.
- **Q7 ACCEPT.** Cursor = base64url without padding (C2 already does); a bad `after` is 422 `VALIDATION`.
- **Q8 ACCEPT.** Mode-off is signalled in the response BODY `code` (OQ-1).
- **Q9, Q10 ACCEPT.** `/icon.svg` exact-public; 429 → `/login?error=limited`.
- **Q11 ACCEPT.** Provisional coverage thresholds 60/60/60/60 in T5; Opus sets `floor(measured) − 2` after T8.
- **Q12 ACCEPT.** D-073; G-149…G-151 in BOTH `docs/KNOWN_GAPS.md` and
  `docs/architecture/23-platform-gap-register.md` (added to T9's file list).
- **Q13 ACCEPT.** T9 adds three assertions to `apps/runtime/src/railway-config.test.ts` (13 → 16 tests); file
  added to T9's list.
- **Q14 OWNER (release).** The app needs `AUTH_MODE=native`, which is runtime-wide. Asked once at release (§7).
- **Q15 PA-3. Q16 PA-2 follow-up. Q17, Q18, Q20 ACCEPT.**
- **Q19 ACCEPT.** Every platform route is a literal `defineRoute({ … })` in a file named `platform-*-routes.ts`
  (wrapping the array with `platformOnlyStrict` is fine).

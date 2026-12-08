VERDICT: CHANGES REQUIRED

# PA-1 plan review — round 2 (convergence)

Reviewed DRAFT-3 at `1cf80f9c`, restricted to round-1 findings 1–8, Opus O1 and contradictions introduced by their amendments. `plan` below means `2026-12-07-platform-admin-pa1.md`; contract/matrix paths are relative to this PA folder. Applied plan:30–46 precedence. OD-1…OD-16, §R rulings and accepted implementation decisions remain settled.

**One BLOCKING item remains:** the signup-helper self-test specifies an incorrect 429 expectation. The distinct-address helper and seven-store P10 design are valid; neither needs redesign.

## Findings

### R2-1 — BLOCKING — Finding 6's self-test throttles the wrong request

- **Plan/contract:** plan:244–260, specifically :251–253; `contracts-backend/c2.md:399–414` (real-signup harness and P10).
- **Code evidence:** `apps/admin/src/http/public-merchant-routes.ts:62–63,152–165` allows five signup attempts per IP and three per email. `apps/admin/src/http/testing/multi-tenant-signup.ts:51–60` increments independent counters per key and allows `used <= limit`. After one signup at each of six addresses, the seventh request from `10.0.0.1` is only that address's **second** attempt; it must not return 429.
- **Executed evidence:** a scratch test booted the unchanged real harness with `RoleTableAccessControl`, seeded the basic plan and exercised those addresses. Requests 1–6 returned 201; request 7 from `10.0.0.1` also returned **201**. Three more fresh-email requests from that address returned 201; its next request returned **429**. Actual output: `statuses: [201,201,201,201,201,201,201,201,201,201,429]`; **1 file / 1 test passed**, exit 0.
- **The address seam is correct:** `packages/http/src/server.ts:561–568` copies `request.ip` to `context.ip`. The existing test at `packages/http/src/route-rate-limit.test.ts:234–249` verifies injected `remoteAddress` reaches that context; its suite passed in this review.
- **Impact:** implementing the highest-priority amendment literally guarantees a red T2 self-test, or encourages weakening a correct limiter. Precedence cannot repair an incorrect assertion inside the amendment itself.

**Exact binding replacement text** — replace the helper-self-test bullet at plan:251–253 with the following. Retain the helper signature, shared-harness no-edit rule and P10 at :254–260:

> - Helper self-test (`apps/admin/src/http/testing/platform-signup-fixture.test.ts`): use one fresh `bootMultiTenant` boot with `accessControl: new RoleTableAccessControl()` and call `await seedBasicPlan(licensing)` before signup. Create six stores through `signUpFixtureStore`, with distinct names, emails `owner1@shop.test`…`owner6@shop.test` and addresses `10.0.0.1`…`10.0.0.6`; all six calls must succeed with the helper's 201/token assertions. Then create four more stores through the same helper, using fresh names and emails `owner7@shop.test`…`owner10@shop.test`, all from `10.0.0.1`; these calls must also succeed. Finally send one direct `app.inject` signup request with the same method, URL, headers and valid payload shape as the helper, but a fresh name/email `owner11@shop.test` and `remoteAddress: "10.0.0.1"`; assert status **429**. Do not use the 201-only helper for this refused request. This last request is the sixth signup attempt from that address. Do not change either production limit, substitute AllowAll access control, edit `multi-tenant-signup.ts`, or share this boot with P10. Close the app in cleanup.
> - T2 additionally runs `export pnpm_config_verify_deps_before_run=false && cd C:/Users/Abdo/Projects/lumo-platform-main-main && node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs --filter @platform/admin exec vitest run src/http/testing/platform-signup-fixture.test.ts --maxWorkers=1 --minWorkers=1 --no-file-parallelism`. The named file must pass with no failed/skipped tests and exit 0; report its test count. This supplements, not replaces, the other T2 matrix commands.

### R2-2 — OPTIONAL — The extra uppercase HTTP comparison uses case-invariant signup ids

- **Plan/contract:** plan:349–357; `contracts-backend/c5.md:338–360` names the shared signup harness for this e2e.
- **Code evidence:** `apps/admin/src/http/testing/multi-tenant-signup.ts:130–133` generates decimal-only UUID strings, so `B.toUpperCase()` equals `B`. The executed signup probe confirmed `uppercaseChangesAnySignedUpId: false` for every returned id.
- **Suggestion:** make that extra HTTP comparison use a letter-bearing fixture, or describe its limitation rather than count it as case-variation evidence. Do not change the accepted `row.id` assembler decision or shared harness merely for this optional note. Finding 2's mechanism is already pinned by the non-vacuous uppercase recording/populated DB facts cases at plan:301–310 and uppercase-to-lowercase assembler spy case at :353–355; this redundant HTTP-test limitation does not independently block convergence.

## Confirmed fixes and precedence

1. **Owner read:** plan:224–242 supersedes C2's bulk-email query and insertion-order rule with per-shop `findFirst`, exact owner-only projection, explicit platform scope, empty-input/deduplication tests and `(createdAt, email)` ordering. The DB fields exist at `packages/db/prisma/schema/tenancy.prisma:62–69`; the existing scoped helper is `services/tenancy/src/infrastructure/prisma-repositories.ts:248–258`.
2. **Canonical id:** plan:38–39,301–310,349–357 supersedes older raw-id binds. T4 deliberately passes the validated request spelling to `findMerchant`, then uses `row.id` downstream. Apply the universal canonical-id preamble inside the profile use case too: the old `ownerEmailsOf([id])` wording at `contracts-backend/c2.md:275` is not an exception. The text-vs-UUID distinction remains real (`tenancy.prisma:5,44,65,80`); no invalid-id repair is permitted.
3. **Corrupt counter:** plan:312–323,471–474 supersedes every clamp reference, including `contracts-backend/c3.md:124–125` and `c4.md:132–133,235`. The valid draft sentinel is confirmed by `services/orders/src/infrastructure/prisma-draft-number-allocator.ts:19–24`; numbering starts/increments at `prisma-order-number-allocator.ts:24–29`. Both unavailable facts, no S5, one inconsistency log and en/ar page assertions are now specified.
4. **Boundary test:** plan:419–433 overrides C7 row 41. Its retained walker/directive/import-shape/per-client checks match `apps/admin-web/src/lib/client-boundary.test.ts:19–74,87–103,124–130`. The new safe reachability target is viable: `contracts-app/c7.md:232–245` defines platform `format.ts` with a type-only import and formatting functions, not the merchant-only money dependency.
5. **Next config:** plan:383–388 overrides `contracts-app/c7.md:113–115` with the non-async promise-returning method, response assertion and unchanged zero-warning gate. An stdin ESLint probe of this method shape returned no output and exit 0 with `--max-warnings=0`.
6. **Signup prerequisite facts:** `Store`, `PASSWORD`, `API`, `PLATFORM` and the fixed clock really are exported (`apps/admin/src/http/testing/multi-tenant-signup.ts:28–30,101–108`). The clock is fixed at `2026-10-16T00:00:00.000Z`. P10's comparison to list order accommodates tied timestamps without guessing a creation-time sequence. Its own fresh seven-store boot is achievable; only the helper self-test expectation remains wrong.
7. **Local scanner / Railway:** plan:41–46,491–497 supersedes the DB guard invocation, obsolete three-zero-exit expectation and optional/13-test post-T9 wording at `matrix-app.md:320,382–386`. Local evidence is G-SCAN; Railway is mandatorily 16 tests after T9. Finding 7 is not upgraded from MINOR/OPTIONAL.
8. **Real-DB search assertions:** plan:262–277 now owns the integration extension, literal `%`/`_`/backslash and owner-selection cases, dynamic `2 + N` count and CI-log execution proof. The file currently has only its original two tests (`services/tenancy/src/infrastructure/prisma-repositories.integration.test.ts:23,49–102`); the amendment supersedes that obsolete count. The accepted gated test arbitrates installed-Prisma escaping; no DB behaviour is guessed here. Finding 8 is not upgraded from MINOR/OPTIONAL.

## Verification and files

All pnpm calls used the supplied `pnpm.cjs` and `pnpm_config_verify_deps_before_run=false`; DB-free test shells explicitly unset `DATABASE_URL_TEST`.

| Executed check                                                  | Actual result                                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Real signup scratch probe                                       | 1 file / 1 test passed, exit 0; status sequence above; fixed clock and decimal-only ids confirmed |
| `@platform/http`: `src/route-rate-limit.test.ts`                | 1 file / 10 tests passed, exit 0                                                                  |
| `@platform/runtime`: classification, Railway, multi-tenant boot | 3 files / 51 tests passed, exit 0: 16 / 13 / 22 respectively on the unchanged base                |
| Exported `scanPrismaTenantWhere(process.cwd())`                 | `{"violations":[],"stale":[],"open":[]}`, exit 0                                                  |
| Non-async `headers()` stdin ESLint probe                        | No output, exit 0 with `--max-warnings=0`                                                         |
| Final git check                                                 | HEAD `1cf80f9c`; staged/unstaged tracked diffs empty; only `?? docs/superpowers/plans/pa/`        |

An initial scratch attempt failed because the harness returns an already-ready Fastify app and disallows adding a hook afterwards. Removed that probe-only hook and reran successfully; no product defect was inferred from that setup error.

The requested review was created early as `plan-review-2.md` and updated with the confirmed blocker. Its final overwrite was refused by `write_file` despite reading the complete short file; this **`plan-review-2-final.md` is the authoritative completed review**, per the brief's fallback rule. Scratch artifacts are outside the repo under `C:/Users/Abdo/AppData/Local/hermes/cache/scratch/pa1-round2-review/`: `review-probe.config.mjs`, `signup-probe.test.ts` and tool-generated Vite cache. No tracked code, branch, dependency or database was changed; no install or `next build` ran. No new-app suite, SQL integration execution or post-T9 16-test result is claimed.

## Per-finding disposition

| Round-1 finding                               | Round-2 status                           | Why / binding fix                                                                                                                                         |
| --------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 — owner-email bulk read                     | **Fixed**                                | plan:224–242: owner-only per-shop `findFirst`, exact projection/scope, no bulk read, deterministic in-memory selection and recording assertions.          |
| 2 — uppercase UUID facts/domains              | **Fixed**                                | plan:38–39,301–310,349–357: canonical ids, `row.id` downstream, non-vacuous recording/assembler/DB assertions. R2-2 is optional extra HTTP-test evidence. |
| 3 — corrupt counter as zero                   | **Fixed**                                | plan:312–323,471–474: no clamp, both facts unavailable, no S5, log and UI tests in both locales.                                                          |
| 4 — verbatim client-boundary test             | **Fixed**                                | plan:419–433: adapted copy, platform counts/files/reachability and retained security checks; overrides C7 row 41.                                         |
| 5 — async `headers()` warning                 | **Fixed**                                | plan:383–388: non-async `Promise.resolve`, config assertion and zero-warning gate; method shape verified with ESLint.                                     |
| 6 — sixth signup 429 / overview population    | **Not fixed completely — BLOCKING R2-1** | plan:245–250,254–260 fixes helper/P10, but :251–253 wrongly expects 429 for the second attempt from one IP. Adopt the exact replacement above.            |
| 7 — Windows guard / Railway counts (MINOR)    | **Fixed**                                | plan:41–46,491–497: G-SCAN locally, mandatory 16 Railway tests post-T9; old matrix expectations lose by precedence. No severity upgrade.                  |
| 8 — missing real-DB wildcard coverage (MINOR) | **Fixed**                                | plan:262–277: assigned file/cases, adapter-only escaping arbiter, count update and CI-log proof. No severity upgrade.                                     |
| O1 — self-questioning dependency-rule grep    | **Fixed**                                | plan:435–437: each rule name exactly once, grep count 2; overrides matrix-app:220.                                                                        |

# PA-1 verification matrix — index (binding)

| Part                                                | File                |
| --------------------------------------------------- | ------------------- |
| Tasks 1–4 (backend), baselines, where-guard scanner | `matrix-backend.md` |
| Tasks 5–9 (app, infra, docs) and the FINAL GATE     | `matrix-app.md`     |

Rules that apply to every task:

- Every command block starts with `export pnpm_config_verify_deps_before_run=false` and runs from the worktree root
  `C:/Users/Abdo/Projects/lumo-platform-main-main` with
  `node C:/Users/Abdo/AppData/Local/node/corepack/v1/pnpm/11.9.0/bin/pnpm.cjs`.
- Report the literal last lines of every command (test counts, typecheck exit code, scanner JSON). "Passes" without
  the output is not accepted.
- Baselines measured on the untouched tree 2026-12-07 (compare, never lower): tenancy 110 passed / 2 skipped; runtime
  boot suites 38; admin tenancy+onboarding 58; where-guard scanner `{"violations":[],"stale":[],"open":[]}`;
  `railway-config` 13 + `tenant-mode-guard` 16; `check-env-docs` 166 variables / 15 docs-only (168 after T6);
  `pnpm arch` no violations; brand lock tests 12.
- Known red on this Windows checkout, not a PA-1 regression: `packages/db/src/prisma-tenant-where.guard.test.ts`
  (21/21 "Invalid or unexpected token"). `next build` is not run locally (symlink EPERM); CI is the check.
- Never run `pnpm install`, never connect to a database, never set `TENANT_MODE=multi`.

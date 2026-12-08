/**
 * Architecture fitness functions (docs/architecture/02, docs/development/WORKSPACE_GUIDE.md).
 * Enforces the dependency direction `domain ← application ← messaging ← infrastructure`, the
 * leaf/port boundaries, the public-entry import rule, and the absence of cycles. Run with
 * `pnpm arch`; runs in CI.
 *
 * @type {import('dependency-cruiser').IConfiguration}
 */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment:
        "Runtime circular dependencies are forbidden. Type-only cycles (erased at compile time, e.g. a barrel re-export importing its own type back) are tolerated.",
      from: {},
      to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } },
    },
    {
      name: "no-deep-package-imports",
      severity: "error",
      comment:
        "Import a workspace package via its public entry (`@platform/<pkg>` or a declared subpath such as `/testing`), never a deep internal `src/*` path.",
      from: { path: "^(packages|services)/([^/]+)/" },
      to: {
        path: "^(packages|services)/([^/]+)/src/",
        pathNot: [
          "^$1/$2/", // same package — relative imports are fine
          "(^|/)src/index\\.ts$", // the public entry
          "/src/[^/]+/index\\.ts$", // a declared subpath entry (e.g. `/testing`)
        ],
      },
    },
    {
      name: "domain-stays-pure",
      severity: "error",
      comment:
        "Domain depends only on the kernel (`@platform/types`, `@platform/utils`) and the shared `@platform/domain` building blocks — never application, messaging, contracts, or infrastructure.",
      from: { path: "(^packages/domain/src/)|(^services/[^/]+/src/domain/)" },
      to: {
        path: "^(packages|services)/",
        pathNot: [
          "^packages/(types|utils|domain)/src/",
          // Scope: this rule's `from` covers packages/domain and every service's domain, so all of them may
          // import the pure, dependency-light @platform/storefront-content (the single shared validator for
          // theme documents; online-store is the only domain that does today). Narrow it if that changes.
          "^packages/storefront-content/src/",
          "(^packages/domain/src/)|(^services/[^/]+/src/domain/)",
        ],
      },
    },
    {
      name: "application-no-messaging-no-infra",
      severity: "error",
      comment:
        "Application must not import `@platform/messaging` or any infrastructure adapter — it depends on domain + ports only (Dependency Inversion).",
      from: { path: "(^packages/application/src/)|(^services/[^/]+/src/application/)" },
      to: {
        path: "^packages/(messaging|db|kafka|redis|clickhouse|storage|secrets|observability|health|id|clock)/src/",
      },
    },
    {
      name: "messaging-no-application-no-infra",
      severity: "error",
      comment:
        "Messaging sits above application and below infrastructure: it must not import the application layer or any infrastructure adapter.",
      from: { path: "^packages/messaging/src/" },
      to: {
        path: "^packages/(application|db|kafka|redis|clickhouse|storage|secrets|observability|health|id|clock)/src/",
      },
    },
    {
      name: "packages-never-import-apps-or-services",
      severity: "error",
      comment: "Shared packages must never import from `apps/`, `services/`, or `edge/`.",
      from: { path: "^packages/" },
      to: { path: "^(apps|services|edge)/" },
    },
    {
      name: "no-cross-service-internals",
      severity: "error",
      comment:
        "A service may not import another service's internals — only shared `@platform/*` packages (and, later, `@platform/domain-events` / `@platform/api-clients`).",
      from: { path: "^services/([^/]+)/" },
      to: {
        path: "^services/([^/]+)/src/",
        pathNot: ["^services/$1/"],
      },
    },
    {
      name: "feature-definitions-only-via-registry",
      severity: "error",
      comment:
        "Feature Registry FREEZE (ADR-0028, P1.1.2): no bounded context imports Feature Definitions/Bundles/CapabilityGraph directly. Access to feature capabilities must go through the Feature Registry public port (`@platform/feature-registry` barrel) or the Registry Engine (`@platform/registry`). This rule is redundant with `no-cross-service-internals` today but is pinned permanently so the boundary survives future refactors.",
      from: { pathNot: "^services/feature-registry/" },
      to: { path: "^services/feature-registry/src/(domain|infrastructure|application)/" },
    },
    {
      name: "apps-no-testing-imports",
      severity: "error",
      comment:
        "WP-17 / Morbeh F-14: a module under apps/*/src (test files are already excluded repo-wide, " +
        "see options.exclude below) must not reach OUT OF ITS OWN APP into another package's " +
        "`/testing` subpath, or into a cross-package `in-memory-*`-named module — those are test " +
        "doubles, never a production composition root's dependency. `pathNot: ['^apps/$1/']` scopes " +
        "this to cross-boundary imports only, deliberately: it does not police an app's own " +
        "same-app fallback scaffolding (e.g. `apps/admin/src/infrastructure/in-memory-audit-trail.ts`, " +
        "used as `deps.auditTrail ?? new InMemoryAuditTrail()` by ~20 of that app's own route tests " +
        "and reached in production only via `wireAdmin`, whose one production caller — " +
        "`apps/runtime/src/api.ts:397` — always passes a real `PrismaAuditTrail`, pinned by " +
        "`apps/runtime/src/api.h-02-audit-trail-regression.test.ts` (H-02); that is a separate, " +
        "already-remediated concern, not this WP's scope). The T17.1 violation this rule exists to " +
        "catch — `apps/runtime/src/composition.ts` importing `InMemoryEventSerializer` from " +
        "`@platform/domain-events/testing`, unconditionally, with no boot-refusal guard — is exactly " +
        "the cross-package case this still catches. " +
        "T17.4: the `objectStorage`/`paymentProvider` guarded fallbacks in " +
        "`apps/runtime/src/composition.ts` do NOT trip this rule and need no exception listing — " +
        "verified, not assumed (UNIFIED-ROADMAP.md §7 rule 1): `InMemoryObjectStorage` is imported " +
        "from `@platform/media`'s public barrel (`services/media/src/index.ts`), not a `/testing` " +
        "subpath or an `in-memory-*`-named file; `InMemoryPaymentProvider` is never imported into " +
        "any `apps/*` file at all — `wirePayments` (`services/payments`) constructs it internally " +
        "only when `paymentProvider` is `undefined`. Both are additionally gated by " +
        "`apps/runtime/src/api.ts`'s `assertProductionObjectStorageConfigured` / " +
        "`assertProductionPaymentProviderConfigured` boot-refusal guards regardless.",
      from: { path: "^apps/([^/]+)/src/" },
      to: {
        path: "(^|/)testing/|(^|/)in-memory-[^/]+\\.ts$",
        pathNot: ["^apps/$1/"],
      },
    },
    {
      name: "platform-admin-no-other-apps",
      severity: "error",
      comment: "Platform admin communicates with other apps over HTTP, not imports.",
      from: { path: "^apps/platform-admin/" },
      to: { path: "^apps/([^/]+)/", pathNot: ["^apps/platform-admin/"] },
    },
    {
      name: "apps-no-platform-admin",
      severity: "error",
      comment: "No app, package, or service outside platform admin may import it.",
      from: { pathNot: ["^apps/platform-admin/"] },
      to: { path: "^apps/platform-admin/" },
    },
  ],
  options: {
    tsPreCompilationDeps: "specify",
    doNotFollow: { path: "node_modules" },
    // Build output is not source. CI runs `pnpm arch` after `pnpm build`, and each Next app's
    // `.next/standalone` holds a traced copy of the workspace; cruising those copies ran out of memory.
    exclude: { path: ["\\.(test|spec)\\.ts$", "(^|/)(\\.next|dist|coverage)/"] },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "types", "default"],
      mainFields: ["module", "main", "types"],
    },
  },
};

import type {
  PlatformMerchant360,
  PlatformMerchantDomain,
  PlatformMerchantFacts,
  PlatformSetupProgress,
} from "@/lib/api/platform";

/**
 * Low-entropy ids and a fully populated Merchant 360 body, shared by the Task 8 tests. Domains are
 * ordered as the real assembler orders them: primary first, then host ascending.
 */
export const MERCHANT_ID = "00000000-0000-4000-8000-000000000002";

export const OWNER_EMAIL = "owner@alpha.test";

export const DOMAINS: readonly PlatformMerchantDomain[] = [
  { host: "alpha-store.morbeh.store", primary: true, verified: true, kind: "platform" },
  { host: "old.alpha.test", primary: false, verified: false, kind: "custom" },
  { host: "shop.alpha.test", primary: false, verified: true, kind: "custom" },
];

export const FACTS: PlatformMerchantFacts = {
  siteType: { status: "ok", value: "store" },
  currency: { status: "ok", value: "EGP" },
  timezone: { status: "ok", value: "Africa/Cairo" },
  staffCount: { status: "ok", value: 3 },
  lastStaffSignInAt: { status: "ok", value: "2026-12-05T09:30:00.000Z" },
  ordersPlaced: { status: "ok", value: 42 },
  lastOrderAt: { status: "ok", value: "2026-12-06T18:45:00.000Z" },
  productCount: { status: "ok", value: 17 },
  customerCount: { status: "ok", value: 120 },
  enabledPaymentMethods: { status: "ok", value: ["cod", "card"] },
  enabledCarriers: { status: "ok", value: ["bosta"] },
  themePublished: { status: "ok", value: true },
  shippingZoneCount: { status: "ok", value: 2 },
  customDomainVerified: { status: "ok", value: true },
};

export const SETUP: PlatformSetupProgress = {
  siteType: "store",
  done: 5,
  total: 5,
  steps: [
    { id: "product", state: "done", reason: null },
    { id: "shipping", state: "done", reason: null },
    { id: "payments", state: "done", reason: null },
    { id: "theme", state: "unknown", reason: "not_tracked" },
    { id: "domain", state: "done", reason: null },
    { id: "order", state: "done", reason: null },
  ],
};

/** What the real setup computation returns when the order counter reads a real 0 (order not done). */
export const SETUP_ZERO_ORDERS: PlatformSetupProgress = {
  ...SETUP,
  done: 4,
  steps: SETUP.steps.map((step) =>
    step.id === "order" ? { id: "order", state: "not_done", reason: null } : step,
  ),
};

/** What the real setup computation returns when the site type cannot be read (no steps, no total). */
export const SETUP_UNREADABLE: PlatformSetupProgress = {
  siteType: null,
  done: 0,
  total: 0,
  steps: [],
};

export function merchant360(
  overrides: {
    readonly profile?: Partial<PlatformMerchant360["profile"]>;
    readonly owner?: PlatformMerchant360["owner"];
    readonly domains?: PlatformMerchant360["domains"];
    readonly facts?: Partial<PlatformMerchantFacts>;
    readonly setup?: PlatformSetupProgress;
  } = {},
): PlatformMerchant360 {
  return {
    profile: {
      id: MERCHANT_ID,
      slug: "alpha-store",
      name: "Alpha Store",
      status: "active",
      createdAt: "2026-10-16T00:00:00.000Z",
      ...overrides.profile,
    },
    owner: "owner" in overrides ? (overrides.owner ?? null) : { email: OWNER_EMAIL },
    domains: overrides.domains ?? { status: "ok", value: DOMAINS },
    facts: { ...FACTS, ...overrides.facts },
    setup: overrides.setup ?? SETUP,
  };
}

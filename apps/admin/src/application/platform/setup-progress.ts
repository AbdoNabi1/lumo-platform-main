import type { Fact, FactUnavailableReason, MerchantFacts, SiteType } from "./merchant-facts";

/**
 * PA-1 (contract C5.2) — the setup checklist of one merchant, computed from its facts. It mirrors
 * admin-web's `buildSetupSteps` rules (product, shipping zone, enabled payment method, verified
 * custom domain, first order; the theme step is never tracked) with one deliberate difference: a
 * fact that cannot be read is `unknown` and left out of the total, never "not done".
 */

export type SetupStepId = "product" | "shipping" | "payments" | "theme" | "domain" | "order";
export type SetupStepState = "done" | "not_done" | "unknown";

export interface SetupStep {
  readonly id: SetupStepId;
  readonly state: SetupStepState;
  /** Why the step is `unknown`; `null` when `done`/`not_done`. The theme step is always `not_tracked`. */
  readonly reason: FactUnavailableReason | null;
}

export interface SetupProgress {
  /** The layout the steps follow; `null` when the site type could not be read (then `steps` is empty). */
  readonly siteType: SiteType | null;
  readonly steps: readonly SetupStep[];
  /** Steps in state `done`. */
  readonly done: number;
  /** Steps in state `done` or `not_done` — `unknown` steps are NOT counted ("n of m"). */
  readonly total: number;
}

const stepOf = <T>(id: SetupStepId, fact: Fact<T>, isDone: (value: T) => boolean): SetupStep =>
  fact.status === "unavailable"
    ? { id, state: "unknown", reason: fact.reason }
    : { id, state: isDone(fact.value) ? "done" : "not_done", reason: null };

const THEME_STEP: SetupStep = { id: "theme", state: "unknown", reason: "not_tracked" };

export function computeSetupProgress(facts: MerchantFacts): SetupProgress {
  if (facts.siteType.status === "unavailable") {
    return { siteType: null, steps: [], done: 0, total: 0 };
  }
  const siteType = facts.siteType.value;
  const domain = stepOf("domain", facts.customDomainVerified, (verified) => verified);
  const steps: readonly SetupStep[] =
    siteType === "store"
      ? [
          stepOf("product", facts.productCount, (count) => count >= 1),
          stepOf("shipping", facts.shippingZoneCount, (count) => count >= 1),
          stepOf("payments", facts.enabledPaymentMethods, (methods) => methods.length >= 1),
          THEME_STEP,
          domain,
          stepOf("order", facts.ordersPlaced, (count) => count >= 1),
        ]
      : [THEME_STEP, domain];
  return {
    siteType,
    steps,
    done: steps.filter((step) => step.state === "done").length,
    total: steps.filter((step) => step.state !== "unknown").length,
  };
}

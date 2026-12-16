import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork, type Database } from "@platform/db";
import type { EventSerializer } from "@platform/domain-events";
import {
  InMemoryEventBus,
  InMemoryEventPublisher,
  InMemoryOutboxStore,
  OutboxRelay,
  OutboxWriter,
  rootEventContext,
  type Subscriber,
} from "@platform/messaging";
import type { TransactionalUnitOfWork } from "@platform/repository";
import {
  GetAbandonedCheckout,
  IssueRecoveryLink,
  ListAbandonedCheckouts,
  ResolveCheckoutLink,
  StartRecoveredCheckout,
} from "./application/abandoned-checkouts.use-cases";
import type { AbandonedCheckoutQueries } from "./domain/abandoned-checkouts";
import type { CheckoutLinkRepository } from "./domain/checkout-link-repository";
import { InMemoryCheckoutLinkRepository } from "./infrastructure/in-memory-checkout-link-repository";
import { InMemoryCheckoutSettingsRepository } from "./infrastructure/in-memory-checkout-settings-repository";
import { PrismaCheckoutSettingsRepository } from "./infrastructure/prisma-checkout-settings-repository";
import {
  GetCheckoutSettings,
  UpdateCheckoutSettings,
} from "./application/checkout-settings.use-cases";
import type { CheckoutSettingsRepository } from "./domain/checkout-settings-repository";
import { PrismaCheckoutLinkRepository } from "./infrastructure/prisma-checkout-link-repository";
import {
  LoadItems,
  SelectPayment,
  SelectShipping,
  SetBillingAddress,
  SetContactEmail,
  SetShippingAddress,
} from "./application/checkout-details.use-cases";
import {
  GenerateOrderDraft,
  GeneratePaymentIntentRequest,
} from "./application/checkout-handoff.use-cases";
import {
  ExpireCheckout,
  Lock,
  RecalculateTotals,
  RequestShippingQuote,
  RequestTaxCalculation,
  ValidateCheckout,
  ValidatePromotion,
} from "./application/checkout-orchestration.use-cases";
import { CompleteCheckout } from "./application/complete-checkout.use-case";
import { AddDiscountCode, RemoveDiscountCode } from "./application/discount-code.use-cases";
import {
  ClaimInvoiceCheckout,
  EstimateDraftTax,
  IssueInvoiceLink,
  ListDraftLinks,
  QuoteDraftShipping,
  RevokeDraftLinks,
  SelectDraftPayment,
  StartDraftCheckout,
} from "./application/draft-checkout.use-cases";
import { FailCheckout } from "./application/fail-checkout.use-case";
import { GetCheckoutSession } from "./application/get-checkout-session.use-case";
import { InitiatePayment, ListPaymentMethods } from "./application/payment-initiation.use-cases";
import { StartCheckout } from "./application/start-checkout.use-case";
import type { CheckoutSessionRepository } from "./domain/checkout-session-repository";
import type {
  CartConsumptionPort,
  CartSnapshotPort,
  DiscountUsagePort,
  DraftOrderCompletionPort,
  InventoryValidationPort,
  ExistingOrderLookupPort,
  OrderCancellationPort,
  OrderPlacedPort,
  OrderStockReservationPort,
  OrderCreationPort,
  PaymentInitiationPort,
  PaymentMethodPort,
  PricingValidationPort,
  PromotionValidationPort,
  ShippingCalculationPort,
  ShopperMarketingConsentPort,
  TaxCalculationPort,
} from "./application/ports";
import { CheckoutEventTranslator } from "./infrastructure/checkout-event-translator";
import { InMemoryCheckoutSessionRepository } from "./infrastructure/in-memory-checkout-session-repository";
import { InMemoryUnitOfWork } from "./infrastructure/in-memory-unit-of-work";
import {
  InMemoryInventoryValidationAdapter,
  InMemoryPricingValidationAdapter,
  InMemoryPromotionValidationAdapter,
  InMemoryShippingCalculationAdapter,
  InMemoryTaxCalculationAdapter,
} from "./infrastructure/in-memory-orchestration-adapters";
import { InMemoryOrderCreationAdapter } from "./infrastructure/in-memory-order-creation-adapter";
import {
  InMemoryPaymentInitiationAdapter,
  InMemoryPaymentMethodAdapter,
} from "./infrastructure/in-memory-payment-adapters";
import { PrismaCheckoutSessionRepository } from "./infrastructure/prisma-checkout-session-repository";
import { CheckoutController } from "./interfaces/checkout.controller";

export interface CheckoutWiringDeps {
  readonly serializer: EventSerializer;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /**
   * Stage 5 (audit remediation, C-03 partial): the 5 orchestration ports `ValidateCheckout`/
   * `RequestTaxCalculation`/`RequestShippingQuote`/`ValidatePromotion`/`SelectShipping` call. Same
   * `deps.X ?? new InMemoryXAdapter()` convention as `wireOrders`'s equivalent fields; absent ⇒ the
   * offline in-memory stubs, unchanged from before these fields existed. `apps/runtime/src/api.ts`
   * refuses to boot outside `local` while any of the 5 are still unresolved
   * (`assertProductionIntegrationPortsConfigured`) — until Stage 6 wires real adapters, every
   * non-local boot is expected to fail closed here, on purpose.
   */
  readonly pricingValidation?: PricingValidationPort;
  readonly inventoryValidation?: InventoryValidationPort;
  /**
   * Plan 3C (G-114): reserves the order's stock when it is placed, and cancels the order if it
   * cannot. Absent ⇒ no reservation at placement, as before.
   */
  readonly stockReservation?: OrderStockReservationPort;
  readonly orderCancellation?: OrderCancellationPort;
  readonly taxCalculation?: TaxCalculationPort;
  readonly shippingCalculation?: ShippingCalculationPort;
  readonly promotionValidation?: PromotionValidationPort;
  /** Phase 2: records each discount's use once an order is placed. Absent ⇒ nothing is recorded. */
  readonly discountUsage?: DiscountUsagePort;
  /** Part 4: tells Orders a draft order's checkout became an order. Absent ⇒ nothing is reported. */
  readonly draftCompletion?: DraftOrderCompletionPort;
  /**
   * C-2: the outbound seam `CompleteCheckout` uses to materialize an order from a completed
   * session. Same `deps.X ?? new InMemoryXAdapter()` convention as the 5 orchestration ports
   * above; absent ⇒ `InMemoryOrderCreationAdapter` (fabricates a deterministic `orderRef`, never
   * persists anything). The real adapter over Orders' `CreateOrderFromCheckout` is a separate task.
   */
  readonly orderCreation?: OrderCreationPort;
  /** Looks up the session's live order before one is created, so a retry reuses it (never a second). Absent => no lookup. */
  readonly existingOrderLookup?: ExistingOrderLookupPort;
  /** Wave 2a: records the marketing box the shopper ticked (Identity owns the consent). Absent => not recorded. */
  readonly marketingConsent?: ShopperMarketingConsentPort;
  /** Wave 2b: announces a placed order (customer confirmation, staff new order). Absent => nobody is mailed. */
  readonly orderPlaced?: OrderPlacedPort;
  /** SF-1 (D1): consumes the shopper's cart once an order is placed. Absent => the cart is left alone. */
  readonly cartConsumption?: CartConsumptionPort;
  /** SF-1 (A5b): proves the bound cart still matches the checkout for a guest completion. Absent => no guard wired. */
  readonly cartSnapshot?: CartSnapshotPort;
  /**
   * WP-13: the two seams to Payments — which methods the merchant offers, and opening the payment
   * for the shopper's selected method. Same `deps.X ?? new InMemoryXAdapter()` convention; `wireAdmin`
   * unconditionally supplies the real adapters over Payments.
   */
  readonly paymentMethods?: PaymentMethodPort;
  readonly paymentInitiation?: PaymentInitiationPort;
  /**
   * Production persistence (G-39/C-01). Present ⇒ `PrismaCheckoutSessionRepository` +
   * `PrismaUnitOfWork`; absent ⇒ in-memory, unchanged. The 5 orchestration ports stay in-memory
   * in both branches — reference-only stubs, not persistence, out of scope for C-01. ADR-0014
   * (WP-10, T10.3): the repository built here is a tenant-agnostic singleton — no `tenantId` at
   * composition time any more.
   */
  readonly prisma?: Database;
}

export interface WiredCheckout {
  readonly checkout: CheckoutController;
  readonly drainOutbox: () => Promise<number>;
  readonly deliveredEventTypes: readonly string[];
}

/** Builds the `CheckoutController` from an already-wired repo + unit of work — shared by both branches so the use-case wiring is written exactly once. */
function buildController(
  sessions: CheckoutSessionRepository & AbandonedCheckoutQueries,
  links: CheckoutLinkRepository,
  settings: CheckoutSettingsRepository,
  unitOfWork: TransactionalUnitOfWork<unknown>,
  deps: CheckoutWiringDeps,
): CheckoutController {
  const pricingValidation = deps.pricingValidation ?? new InMemoryPricingValidationAdapter();
  const inventoryValidation = deps.inventoryValidation ?? new InMemoryInventoryValidationAdapter();
  const taxCalculation = deps.taxCalculation ?? new InMemoryTaxCalculationAdapter();
  const shippingCalculation = deps.shippingCalculation ?? new InMemoryShippingCalculationAdapter();
  const promotionValidation = deps.promotionValidation ?? new InMemoryPromotionValidationAdapter();
  const orderCreation = deps.orderCreation ?? new InMemoryOrderCreationAdapter();
  const paymentMethods = deps.paymentMethods ?? new InMemoryPaymentMethodAdapter();
  const paymentInitiation = deps.paymentInitiation ?? new InMemoryPaymentInitiationAdapter();

  const recoveryDeps = {
    abandoned: sessions,
    sessions,
    links,
    unitOfWork,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
  };
  const draftDeps = {
    sessions,
    links,
    unitOfWork,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    taxCalculation,
  };

  return new CheckoutController({
    startCheckout: new StartCheckout({ sessions, unitOfWork, idGenerator: deps.idGenerator }),
    getCheckoutSession: new GetCheckoutSession({ sessions }),
    completeCheckout: new CompleteCheckout({
      sessions,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      orderCreation,
      ...(deps.existingOrderLookup === undefined
        ? {}
        : { existingOrder: deps.existingOrderLookup }),
      // Only the caller's own adapter gates completion (Plan 2B-3). The offline in-memory stub used
      // by `ValidateCheckout` when nothing is supplied stays out of it, so in-memory callers keep
      // completing exactly as before.
      ...(deps.inventoryValidation === undefined
        ? {}
        : { inventoryValidation: deps.inventoryValidation }),
      ...(deps.stockReservation === undefined ? {} : { stockReservation: deps.stockReservation }),
      ...(deps.orderCancellation === undefined
        ? {}
        : { orderCancellation: deps.orderCancellation }),
      promotionValidation,
      taxCalculation,
      ...(deps.discountUsage === undefined ? {} : { discountUsage: deps.discountUsage }),
      ...(deps.draftCompletion === undefined ? {} : { draftCompletion: deps.draftCompletion }),
      settings,
      ...(deps.marketingConsent === undefined ? {} : { marketingConsent: deps.marketingConsent }),
      ...(deps.orderPlaced === undefined ? {} : { orderPlaced: deps.orderPlaced }),
      ...(deps.cartConsumption === undefined ? {} : { cartConsumption: deps.cartConsumption }),
      ...(deps.cartSnapshot === undefined ? {} : { cartSnapshot: deps.cartSnapshot }),
    }),
    failCheckout: new FailCheckout({
      sessions,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    loadItems: new LoadItems({ sessions, unitOfWork }),
    setBillingAddress: new SetBillingAddress({ sessions, unitOfWork }),
    setShippingAddress: new SetShippingAddress({ sessions, unitOfWork, settings }),
    setContactEmail: new SetContactEmail({ sessions, unitOfWork, settings }),
    selectShipping: new SelectShipping({ sessions, unitOfWork, shippingCalculation }),
    selectPayment: new SelectPayment({ sessions, unitOfWork, paymentMethods }),
    listPaymentMethods: new ListPaymentMethods({ paymentMethods }),
    initiatePayment: new InitiatePayment({ sessions, unitOfWork, paymentInitiation }),
    validateCheckout: new ValidateCheckout({ sessions, pricingValidation, inventoryValidation }),
    requestTaxCalculation: new RequestTaxCalculation({
      sessions,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      taxCalculation,
      promotionValidation,
    }),
    requestShippingQuote: new RequestShippingQuote({ sessions, shippingCalculation }),
    validatePromotion: new ValidatePromotion({
      sessions,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      promotionValidation,
    }),
    recalculateTotals: new RecalculateTotals({
      sessions,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      promotionValidation,
      taxCalculation,
    }),
    addDiscountCode: new AddDiscountCode({
      sessions,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      promotionValidation,
      taxCalculation,
    }),
    removeDiscountCode: new RemoveDiscountCode({
      sessions,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      promotionValidation,
      taxCalculation,
    }),
    lock: new Lock({ sessions, unitOfWork, idGenerator: deps.idGenerator, clock: deps.clock }),
    expireCheckout: new ExpireCheckout({
      sessions,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    generateOrderDraft: new GenerateOrderDraft({ sessions }),
    generatePaymentIntentRequest: new GeneratePaymentIntentRequest({ sessions }),
    listAbandonedCheckouts: new ListAbandonedCheckouts(recoveryDeps),
    getAbandonedCheckout: new GetAbandonedCheckout(recoveryDeps),
    issueRecoveryLink: new IssueRecoveryLink(recoveryDeps),
    resolveCheckoutLink: new ResolveCheckoutLink(recoveryDeps),
    startRecoveredCheckout: new StartRecoveredCheckout(recoveryDeps),
    startDraftCheckout: new StartDraftCheckout(draftDeps),
    selectDraftPayment: new SelectDraftPayment(draftDeps),
    quoteDraftShipping: new QuoteDraftShipping({ shippingCalculation }),
    estimateDraftTax: new EstimateDraftTax({ taxCalculation }),
    issueInvoiceLink: new IssueInvoiceLink(draftDeps),
    claimInvoiceCheckout: new ClaimInvoiceCheckout(draftDeps),
    revokeDraftLinks: new RevokeDraftLinks(draftDeps),
    listDraftLinks: new ListDraftLinks({ links }),
    getCheckoutSettings: new GetCheckoutSettings({ settings }),
    updateCheckoutSettings: new UpdateCheckoutSettings({ settings, unitOfWork }),
  });
}

/**
 * Composition root for the Checkout context. Prisma slice (`PrismaCheckoutSessionRepository` +
 * `PrismaUnitOfWork`) when `prisma` is present; else in-memory, including offline stubs for the 5
 * orchestration ports (production swaps these for the Pricing/Inventory/Finance/Shipping/
 * Promotions adapters, or the ADR-0012 saga's own activities — untouched by this change).
 */
export function wireCheckout(deps: CheckoutWiringDeps): WiredCheckout {
  if (deps.prisma !== undefined) {
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(deps.prisma),
      translator: new CheckoutEventTranslator(),
      serializer: deps.serializer,
      clock: deps.clock,
      producer: "checkout",
    });
    // ADR-0014, WP-10 T10.3: no tenantId at composition time — every repository takes it per
    // call and merges it into the event context at write time.
    const context = rootEventContext(deps.idGenerator);
    const sessions = new PrismaCheckoutSessionRepository({ prisma: deps.prisma, outbox, context });
    const unitOfWork = new PrismaUnitOfWork(deps.prisma);

    return {
      checkout: buildController(
        sessions,
        new PrismaCheckoutLinkRepository({ prisma: deps.prisma }),
        new PrismaCheckoutSettingsRepository(deps.prisma),
        unitOfWork,
        deps,
      ),
      drainOutbox: async () => 0,
      deliveredEventTypes: [],
    };
  }

  const outboxStore = new InMemoryOutboxStore();
  const outboxWriter = new OutboxWriter({
    store: outboxStore,
    translator: new CheckoutEventTranslator(),
    serializer: deps.serializer,
    clock: deps.clock,
    producer: "checkout",
  });
  const context = rootEventContext(deps.idGenerator);

  const sessions = new InMemoryCheckoutSessionRepository({
    outbox: outboxWriter,
    context,
    clock: deps.clock,
  });
  const unitOfWork = new InMemoryUnitOfWork();
  const controller = buildController(
    sessions,
    new InMemoryCheckoutLinkRepository(),
    new InMemoryCheckoutSettingsRepository(),
    unitOfWork,
    deps,
  );

  const bus = new InMemoryEventBus();
  const delivered: string[] = [];
  const sink: Subscriber = async (record) => {
    delivered.push(record.headers.type ?? record.topic);
  };
  bus.subscribe("checkout.checkout_session.completed.v1", sink);
  bus.subscribe("checkout.checkout_session.failed.v1", sink);
  bus.subscribe("checkout.checkout_session.recalculated.v1", sink);
  bus.subscribe("checkout.checkout_session.locked.v1", sink);
  bus.subscribe("checkout.checkout_session.expired.v1", sink);

  const relay = new OutboxRelay({
    store: outboxStore,
    publisher: new InMemoryEventPublisher(bus),
    clock: deps.clock,
  });

  return {
    checkout: controller,
    drainOutbox: () => relay.drainOnce(),
    deliveredEventTypes: delivered,
  };
}

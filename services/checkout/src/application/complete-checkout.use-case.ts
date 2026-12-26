import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { Guard, isDomainError } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import {
  BusinessRuleError,
  type DomainError,
  logger,
  NotFoundError,
  ValidationError,
} from "@platform/utils";
import type { CheckoutSession } from "../domain/checkout-session";
import { OutOfStockError } from "../domain/out-of-stock-error";
import type { CheckoutSessionRepository } from "../domain/checkout-session-repository";
import { addressRuleIssues, addressRulesFor } from "../domain/checkout-settings";
import type { CheckoutSettingsRepository } from "../domain/checkout-settings-repository";
import { refreshDiscountsAndTax } from "./discount-code.use-cases";
import type {
  CartConsumptionPort,
  CartSnapshotPort,
  DiscountUsagePort,
  DraftOrderCompletionPort,
  ExistingOrderLookupPort,
  InventoryValidationPort,
  OrderCancellationPort,
  OrderPlacedPort,
  OrderCreationPort,
  OrderStockReservationPort,
  PromotionValidationPort,
  ShopperMarketingConsentPort,
  StockReservationResult,
  TaxCalculationPort,
} from "./ports";

export interface CompleteCheckoutInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly checkoutSessionId: string;
  readonly idempotencyKey: string;
  /** Part 4: the staff member completing a draft (admin route only; never a public body). */
  readonly actorRef?: string;
  /**
   * SF-1 (A5b): set by the guest `/complete` route only (never read from a JSON body). A NEW order is
   * then placed only when the cart the checkout was started from is still the shopper's own active
   * cart and holds exactly the checkout's lines; a draft/invoice session is never held to a cart.
   */
  readonly requireCartSnapshot?: boolean;
}

export interface CompleteCheckoutOutput {
  readonly checkoutSessionId: string;
  readonly state: string;
  readonly orderRef: string;
}

export interface CompleteCheckoutDeps {
  readonly sessions: CheckoutSessionRepository;
  readonly unitOfWork: TransactionalUnitOfWork<unknown>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  readonly orderCreation: OrderCreationPort;
  /**
   * Defence in depth: when present, the session's live order (if any) is looked up BEFORE one is created
   * and reused instead of creating a second. Orders commit in their own transaction, so a session save
   * that fails after the order exists (an optimistic-lock conflict) leaves an order the session does
   * not know about; the retry that follows finds it here. Absent => no lookup, as before.
   */
  readonly existingOrder?: ExistingOrderLookupPort;
  /**
   * Plan 2B-3: when present, the session's items are checked against stock BEFORE the order is
   * created, and an insufficient result refuses the completion. Optional so callers that never
   * wired a stock source (and every earlier test) behave exactly as before.
   */
  readonly inventoryValidation?: InventoryValidationPort;
  /**
   * Plan 3C (G-114): when present, the stock is reserved for the order as soon as it is placed. The
   * validation above stays as the cheap first check; this is the race-proof second one — two
   * shoppers can both pass validation for the last unit, and only one can reserve it.
   */
  readonly stockReservation?: OrderStockReservationPort;
  /** Plan 3C: cancels the order when its stock could not be reserved. Optional, like the port above. */
  readonly orderCancellation?: OrderCancellationPort;
  /** Wave 2b: the order-confirmation and staff new-order mails, after the commit and best effort. */
  readonly orderPlaced?: OrderPlacedPort;
  /** Phase 2: when present, the discounts are worked out once more right before the order exists. */
  readonly promotionValidation?: PromotionValidationPort;
  /** Phase 2: when present, a change of discounts re-works the tax that was already requested. */
  readonly taxCalculation?: TaxCalculationPort;
  /** Phase 2: when present, each discount's use is recorded after the order is placed (best effort). */
  readonly discountUsage?: DiscountUsagePort;
  /** Part 4: when present, a draft order's checkout reports the order to Orders (best effort). */
  readonly draftCompletion?: DraftOrderCompletionPort;
  /**
   * Wave 2a: when present, the stored shipping address is checked against the shop's CURRENT
   * checkout settings right before the order is placed - a setting changed while the shopper was
   * mid-checkout still binds them. Absent => no settings check, as before.
   */
  readonly settings?: CheckoutSettingsRepository;
  /**
   * Wave 2a: when present, a shopper who ticked the marketing box has that consent recorded once the
   * order is placed (best effort: a failure is logged and never fails the order).
   */
  readonly marketingConsent?: ShopperMarketingConsentPort;
  /**
   * SF-1 (D1): consumes the shopper's cart once the order is placed (AWAITED, after the commit, best
   * effort). Absent => the cart is left alone, as before.
   */
  readonly cartConsumption?: CartConsumptionPort;
  /** SF-1 (A5b): proves the bound cart still matches the checkout, for `requireCartSnapshot` callers. */
  readonly cartSnapshot?: CartSnapshotPort;
}

/**
 * Completes a checkout session by materializing the order via `OrderCreationPort` (C-2), emitting
 * `checkout.completed`. Idempotent per `idempotencyKey`: if the session was already completed by a
 * prior call (`session.orderRef !== null`), short-circuits and returns the recorded `orderRef`
 * without regenerating the order draft or calling the port again — Orders has no
 * `findByIdempotencyKey`, so this is done via session state rather than a repository lookup.
 */
export class CompleteCheckout implements UseCase<
  CompleteCheckoutInput,
  CompleteCheckoutOutput,
  DomainError
> {
  private readonly deps: CompleteCheckoutDeps;

  constructor(deps: CompleteCheckoutDeps) {
    this.deps = deps;
  }

  async execute(
    input: CompleteCheckoutInput,
  ): Promise<Result<CompleteCheckoutOutput, DomainError>> {
    const idempotencyKey = Guard.againstEmpty(input.idempotencyKey, "idempotencyKey");
    if (!idempotencyKey.ok) return err(idempotencyKey.error);

    // Parts 3 and 4: set inside the unit of work, read after it commits (properties, so TypeScript
    // does not narrow them to `undefined` across the callback).
    const after: {
      from?: string;
      draftOrderRef?: string;
      marketing?: { readonly customerRef: string | undefined; readonly checkoutSessionId: string };
      placed?: { readonly orderRef: string; readonly customerRef: string | undefined };
      cart?: {
        readonly cartRef: string;
        readonly checkoutSessionId: string;
        readonly sessionRef: string;
      };
    } = {};
    const result = await this.deps.unitOfWork.run<Result<CompleteCheckoutOutput, DomainError>>(
      async (tx) => {
        const session = await this.deps.sessions.findById(
          input.checkoutSessionId,
          input.tenantId,
          tx,
        );
        if (session === null) {
          return err(new NotFoundError("Checkout session not found"));
        }
        after.from = session.recoveredFromRef;
        after.draftOrderRef = session.draftTerms?.draftOrderRef;

        if (session.orderRef !== null) {
          return ok({
            checkoutSessionId: session.id.toString(),
            state: session.state.value,
            orderRef: session.orderRef,
          });
        }

        // C-2 fix-round-1: a failed/expired session still carries its items/addresses/totals from
        // before the transition (fail()/expire() don't clear them), so generateOrderDraft() below
        // would succeed and the real orderCreation.create() call would fire — creating a live,
        // orphaned order — before session.complete()'s own ensureOpen() ever gets a chance to reject
        // it. Reject here, before any side-effecting call, using the same "not open" rule
        // CheckoutSession's private ensureOpen() enforces (checkout-session.ts).
        if (!session.state.isOpen) {
          return err(
            new BusinessRuleError(
              `Checkout session is ${session.state.value} and can no longer be modified`,
            ),
          );
        }

        // One checkout session, one order: Orders commit in their own transaction, so an earlier
        // execution may have placed the order and then failed to record it on the session (its save
        // lost an optimistic-lock race). Reuse that order; never place a second. A failing lookup
        // throws: an order is never created blindly. The reused order was validated and priced when
        // it was placed, so the checks below (settings, discounts, stock) do not run again - the stock
        // it already holds would count against itself.
        const existing =
          this.deps.existingOrder === undefined
            ? null
            : await this.deps.existingOrder.findForCheckout({
                tenantId: input.tenantId,
                checkoutSessionId: session.id.toString(),
              });

        let draft;
        let orderRef: string;
        let orderCustomerRef: string | undefined;
        if (existing !== null) {
          try {
            draft = session.generateOrderDraft();
          } catch (error) {
            if (isDomainError(error)) return err(error);
            throw error;
          }
          orderRef = existing.orderRef;
          orderCustomerRef = existing.customerRef;
        } else {
          // SF-1 (A1/A5b): a guest order is placed only from the shopper's own ACTIVE cart, and only
          // while that cart still holds what this checkout holds. After the existing-order lookup (an
          // order that already exists is recovered, not re-guarded), before anything is validated or
          // created. Fails closed: a failing check rejects and no order is placed.
          if (input.requireCartSnapshot === true && session.draftTerms === undefined) {
            const refusal = await this.refuseStaleCart(session, input.tenantId);
            if (refusal !== null) return err(refusal);
          }

          // Wave 2a: the shop may have changed what an address needs since the shopper typed theirs. A
          // draft order's checkout (the merchant's own terms) and a merchant completing it are not held
          // to it; a shopper's checkout is, with the same 422 fields the address step gives.
          if (
            this.deps.settings !== undefined &&
            session.draftTerms === undefined &&
            input.actorRef === undefined &&
            session.shippingAddress !== undefined
          ) {
            const rules = addressRulesFor(await this.deps.settings.find(input.tenantId, tx));
            const issues = addressRuleIssues(rules, session.shippingAddress);
            if (issues.length > 0) return err(new ValidationError("Invalid address", issues));
          }

          // Phase 2: a code can run out, expire or stop qualifying between the last recalculation and
          // this click. Work the discounts out once more; if they moved, show the shopper the new total
          // instead of placing an order at a price they never saw. `DISCOUNTS_CHANGED:` is the prefix
          // the storefront reads, like `OUT_OF_STOCK:`.
          if (this.deps.promotionValidation !== undefined) {
            const taxBefore = session.taxMinor;
            try {
              const { discountsChanged } = await refreshDiscountsAndTax(
                session,
                {
                  promotionValidation: this.deps.promotionValidation,
                  taxCalculation: this.deps.taxCalculation,
                },
                input.tenantId,
              );
              if (discountsChanged || session.taxMinor !== taxBefore) {
                session.recalculateTotals(this.deps.idGenerator.generate(), this.deps.clock.now());
                await this.deps.sessions.save(session, input.tenantId, tx);
                return err(
                  new BusinessRuleError(
                    "DISCOUNTS_CHANGED: the discounts changed; review the new total",
                  ),
                );
              }
            } catch (error) {
              if (isDomainError(error)) return err(error);
              throw error;
            }
          }

          try {
            draft = session.generateOrderDraft();
          } catch (error) {
            if (isDomainError(error)) return err(error);
            throw error;
          }

          // Plan 2B-3: refuse before the order exists, so a shopper never owns an order for stock that
          // is not there. The `OUT_OF_STOCK:` prefix is the contract the storefront reads. A session
          // that already completed returned above, so a retried complete never re-validates.
          if (this.deps.inventoryValidation !== undefined) {
            const stock = await this.deps.inventoryValidation.validate(
              session.items,
              input.tenantId,
            );
            if (!stock.valid) {
              return err(
                new OutOfStockError(stock.reason ?? "insufficient stock", stock.lines ?? []),
              );
            }
          }

          const created = await this.deps.orderCreation.create({
            tenantId: input.tenantId,
            checkoutSessionId: session.id.toString(),
            customerRef: draft.customerRef,
            contactEmail: draft.contactEmail,
            currency: session.currency,
            items: draft.items,
            billingAddress: draft.billingAddress,
            shippingAddress: draft.shippingAddress,
            totals: draft.totals,
            ...(draft.shippingMethod === undefined ? {} : { shippingMethod: draft.shippingMethod }),
            ...(draft.discounts.length === 0 ? {} : { discounts: draft.discounts }),
            ...(draft.lineDiscounts === undefined ? {} : { lineDiscounts: draft.lineDiscounts }),
            idempotencyKey: input.idempotencyKey,
          });

          orderRef = created.orderRef;
          orderCustomerRef = created.customerRef;
        }

        // Plan 3C (G-114): hold the stock for the order. If another shopper took it in the meantime,
        // undo the order — release whatever was held, cancel it — and refuse like the validation gate
        // does. The session is left untouched and open, exactly as that gate leaves it, so the shopper
        // can go back to the cart, adjust it, and complete again (which places a new order).
        if (this.deps.stockReservation !== undefined) {
          const reserved = await this.reserveStock(orderRef, session.items, input.tenantId);
          if (!reserved.ok) {
            await this.undoOrder(orderRef, input.tenantId);
            let lines: NonNullable<
              Awaited<ReturnType<InventoryValidationPort["validate"]>>["lines"]
            > = [];
            try {
              lines =
                (await this.deps.inventoryValidation?.validate(session.items, input.tenantId))
                  ?.lines ?? [];
            } catch {
              // Refusal remains authoritative if the advisory recheck fails.
            }
            return err(new OutOfStockError(reserved.reason, lines));
          }
        }

        try {
          session.complete(orderRef, this.deps.idGenerator.generate(), this.deps.clock.now());
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }

        await this.deps.sessions.save(session, input.tenantId, tx);
        after.placed = { orderRef, customerRef: draft.customerRef ?? orderCustomerRef };
        // SF-1 (D1): a shopper's cart-based checkout consumes its cart; a draft/invoice session has none
        // (its cartRef is the synthetic `draft:<ref>`), and a staff completion (actorRef) is a draft.
        if (
          session.draftTerms === undefined &&
          input.actorRef === undefined &&
          session.cartRef.trim() !== ""
        ) {
          after.cart = {
            cartRef: session.cartRef,
            checkoutSessionId: session.id.toString(),
            sessionRef: session.sessionRef,
          };
        }
        if (session.marketingOptIn === true) {
          after.marketing = {
            customerRef: draft.customerRef ?? orderCustomerRef,
            checkoutSessionId: session.id.toString(),
          };
        }

        // Phase 2: count each discount's use. The order already exists, so a failure here must not
        // undo it; Coupons dedupes by order, and a retried completion returns early above.
        // A discount that took nothing off this order is not a use of it.
        const used = draft.discounts.filter((discount) => discount.amountMinor > 0);
        if (this.deps.discountUsage !== undefined && used.length > 0) {
          try {
            await this.deps.discountUsage.record({
              tenantId: input.tenantId,
              orderRef,
              ...(draft.customerRef === undefined ? {} : { customerRef: draft.customerRef }),
              ...(draft.contactEmail === undefined ? {} : { email: draft.contactEmail }),
              applied: used,
            });
          } catch {
            // Best effort by design (spec "Placing the order and recording usage").
          }
        }

        return ok({
          checkoutSessionId: session.id.toString(),
          state: session.state.value,
          orderRef,
        });
      },
    );

    if (result.ok && after.from !== undefined) {
      await this.markOriginalRecovered(after.from, result.value.orderRef, input.tenantId);
    }
    if (result.ok && after.marketing !== undefined) {
      await this.recordMarketingConsent(after.marketing, input.tenantId);
    }
    if (result.ok && after.placed !== undefined) {
      // Started after the commit and deliberately NOT awaited: the mails (customer confirmation plus
      // every staff recipient, each a provider round trip of up to 10-20 s on a slow provider) must
      // not hold the shopper on "Processing". announceOrderPlaced catches and logs everything itself;
      // the trailing catch only guards the logger so no rejection can ever go unhandled.
      void this.announceOrderPlaced(after.placed, input.tenantId).catch(() => undefined);
    }
    if (result.ok && after.cart !== undefined) {
      // AWAITED on purpose (unlike announceOrderPlaced): the storefront asks for the cart count the
      // moment this answers and must see 0. Best effort: consumeCart logs and swallows everything.
      await this.consumeCart(after.cart, input.tenantId);
    }
    if (result.ok && after.draftOrderRef !== undefined) {
      await this.reportDraftCompletion(after.draftOrderRef, result.value.orderRef, input);
    }
    return result;
  }

  /**
   * SF-1 (A5b): null when the bound cart still matches the checkout; else the refusal. `missing` is the
   * same not-found a stranger's checkout gets, so an unknown, foreign-tenant and foreign-session cart
   * cannot be told apart. A port that is not wired fails closed (never an order from an unproven cart).
   */
  private async refuseStaleCart(
    session: CheckoutSession,
    tenantId: string,
  ): Promise<DomainError | null> {
    if (this.deps.cartSnapshot === undefined) {
      throw new Error("CompleteCheckout: the cart snapshot port is required but not wired");
    }
    const state = await this.deps.cartSnapshot.check({
      tenantId,
      sessionRef: session.sessionRef,
      cartRef: session.cartRef,
      items: session.items,
    });
    if (state === "match") return null;
    if (state === "missing") return new NotFoundError("Checkout session not found");
    if (state === "inactive") return new BusinessRuleError("CART_NOT_ACTIVE: Cart is not active");
    return new BusinessRuleError("CART_CHANGED: Cart changed");
  }

  /**
   * SF-1 (D1): the order is placed and committed, so its cart is consumed. After the commit and best
   * effort: the cart refusing (already checked out, empty, missing, not the shopper's) or throwing is
   * logged and never undoes or fails the order. Ids only: never the exception text, never `sessionRef`.
   */
  private async consumeCart(
    cart: {
      readonly cartRef: string;
      readonly checkoutSessionId: string;
      readonly sessionRef: string;
    },
    tenantId: string,
  ): Promise<void> {
    if (this.deps.cartConsumption === undefined) return;
    try {
      await this.deps.cartConsumption.consume({ tenantId, ...cart });
    } catch {
      logger.warn("checkout.cart_consume_failed", {
        tenantId,
        cartRef: cart.cartRef,
        checkoutSessionId: cart.checkoutSessionId,
      });
    }
  }

  /**
   * Wave 2b: the order exists and its checkout committed, so it can be announced (customer confirmation,
   * staff new-order). After the commit and best effort: a failure is logged as a count only and
   * never undoes or fails the order. A retried completion returns early above and never re-announces.
   * The caller starts it and does not await it (the shopper must not wait on a mail provider).
   */
  private async announceOrderPlaced(
    placed: { readonly orderRef: string; readonly customerRef: string | undefined },
    tenantId: string,
  ): Promise<void> {
    if (this.deps.orderPlaced === undefined) return;
    try {
      await this.deps.orderPlaced.orderPlaced({ tenantId, ...placed });
    } catch {
      // A fixed event name and a count: never the exception text (a provider's message can carry a
      // recipient or a credential), the tenant or the order. Provider detail belongs to the mail layer.
      logger.warn("order placed announcement failed", { failed: 1 });
    }
  }

  /**
   * Wave 2a (D35): the shopper ticked "email me news and offers", so the customer the order was placed
   * for agrees to marketing email. After the commit and best effort, like the reports above: the order
   * already exists, so a failure here is logged (warn) and never undoes or fails it. A shopper with no
   * customer to attach the consent to (nothing resolved one) is logged at info and nothing is written.
   */
  private async recordMarketingConsent(
    marketing: { readonly customerRef: string | undefined; readonly checkoutSessionId: string },
    tenantId: string,
  ): Promise<void> {
    if (this.deps.marketingConsent === undefined) return;
    if (marketing.customerRef === undefined) {
      logger.info("marketing opt-in ticked but no customer to record it for", {
        tenantId,
        checkoutSessionId: marketing.checkoutSessionId,
      });
      return;
    }
    try {
      await this.deps.marketingConsent.record({
        tenantId,
        customerRef: marketing.customerRef,
        checkoutSessionId: marketing.checkoutSessionId,
      });
    } catch (error) {
      logger.warn("could not record the shopper's marketing consent", {
        tenantId,
        checkoutSessionId: marketing.checkoutSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Part 4 (Ruling 11): a draft order's checkout became `orderRef` — tell Orders, after the commit, best
   * effort: a refusal is logged with the port's own reason and never fails the order. The invoice links
   * are NOT revoked: a completed draft's link must still answer "this order has already been placed".
   * A retried completion returns early above and lands here again, so a missed report is sent again.
   */
  private async reportDraftCompletion(
    draftOrderRef: string,
    orderRef: string,
    input: CompleteCheckoutInput,
  ): Promise<void> {
    if (this.deps.draftCompletion === undefined) return;
    try {
      await this.deps.draftCompletion.complete({
        tenantId: input.tenantId,
        draftOrderRef,
        orderRef,
        ...(input.actorRef === undefined ? {} : { actorRef: input.actorRef }),
      });
    } catch (error) {
      logger.warn("could not record a draft order's completion", {
        tenantId: input.tenantId,
        draftOrderRef,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** A reservation that throws is a failed reservation: the order must not stand on stock nobody holds. */
  private async reserveStock(
    orderRef: string,
    items: Parameters<OrderStockReservationPort["reserve"]>[1],
    tenantId: string,
  ): Promise<StockReservationResult> {
    try {
      // The port is present: the caller checked.
      return await (this.deps.stockReservation as OrderStockReservationPort).reserve(
        orderRef,
        items,
        tenantId,
      );
    } catch {
      return { ok: false, reason: "insufficient stock" };
    }
  }

  /** Releases what was held and cancels the order. Each step is best-effort: neither may mask the refusal. */
  private async undoOrder(orderRef: string, tenantId: string): Promise<void> {
    try {
      await this.deps.stockReservation?.release(orderRef, tenantId);
    } catch {
      // The cancellation below releases again; nothing more to do here.
    }
    try {
      await this.deps.orderCancellation?.cancel(orderRef, tenantId);
    } catch {
      // The shopper is told the stock is gone either way; the order is left for the merchant to cancel.
    }
  }

  /**
   * Order operations Part 3: the recovered checkout became `orderRef`, so the abandoned original is
   * stamped "Recovered" and expired — its own browser can no longer place it. Its OWN unit of work,
   * after the completion committed, and best effort: the order already exists (OrderCreationPort
   * commits on its own), so a conflict here (the original browser touched the session) must never
   * undo the completion. A retried completion returns early above and lands here again, so a missed
   * mark is healed. An original its shopper already placed, or one already marked, is left alone.
   */
  private async markOriginalRecovered(
    originalId: string,
    orderRef: string,
    tenantId: string,
  ): Promise<void> {
    try {
      await this.deps.unitOfWork.run(async (tx) => {
        const original = await this.deps.sessions.findById(originalId, tenantId, tx);
        if (
          original === null ||
          original.state.value === "completed" ||
          original.recoveredOrderRef !== undefined
        ) {
          return;
        }
        original.markRecovered(orderRef, this.deps.idGenerator.generate(), this.deps.clock.now());
        await this.deps.sessions.save(original, tenantId, tx);
      });
    } catch {
      // Best effort by design (see above); the list shows it as not recovered until a retry marks it.
    }
  }
}

import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, logger, NotFoundError } from "@platform/utils";
import type { PaymentIntent } from "../domain/payment-intent";
import {
  notifyBestEffort,
  type PaymentIntentIdInput,
  type PaymentIntentStatusOutput,
  type PaymentLifecycleDeps,
  withConcurrencyRetry,
} from "./payment-lifecycle.use-cases";

export interface VoidPaymentOutput extends PaymentIntentStatusOutput {
  /** False: the provider cannot cancel (Paymob) or did not confirm it, so the customer may still be able to pay there. */
  readonly providerCancelled: boolean;
}

const MAX_CONCURRENCY_RETRIES = 5;
const isUncollected = (intent: PaymentIntent): boolean =>
  intent.status.value === "created" || intent.status.value === "authorized";

/**
 * Cancels a payment nobody collected, at the provider first and then in our record (G-129). The provider is asked
 * outside any transaction, under one key per payment, so asking twice is harmless. When it does not confirm:
 *  - `created` is cancelled here all the same; money that still arrives is recorded (`prepareProviderCapture`);
 *  - `authorized` stays, because the customer's card is still held and the record must say so.
 * Any other payment is left as it is.
 */
export class VoidPayment implements UseCase<PaymentIntentIdInput, VoidPaymentOutput, DomainError> {
  private readonly deps: PaymentLifecycleDeps;

  constructor(deps: PaymentLifecycleDeps) {
    this.deps = deps;
  }

  async execute(input: PaymentIntentIdInput): Promise<Result<VoidPaymentOutput, DomainError>> {
    const { paymentIntentId, tenantId } = input;
    const found = await this.deps.unitOfWork.run((tx) =>
      this.deps.intents.findById(paymentIntentId, tenantId, tx),
    );
    if (found === null) return err(new NotFoundError("Payment intent not found"));
    if (!isUncollected(found)) {
      return ok({ paymentIntentId, status: found.status.value, providerCancelled: false });
    }

    const providerCancelled = await this.cancelAtProvider(found, tenantId);

    const { intent, changed } = await withConcurrencyRetry(MAX_CONCURRENCY_RETRIES, () =>
      this.deps.unitOfWork.run(async (tx) => {
        const current = (await this.deps.intents.findById(paymentIntentId, tenantId, tx)) ?? found;
        const cancels =
          isUncollected(current) && (providerCancelled || current.status.value === "created");
        if (cancels) {
          current.transition("cancelled", this.deps.idGenerator.generate(), this.deps.clock.now());
          await this.deps.intents.save(current, tenantId, tx);
        }
        return { intent: current, changed: cancels };
      }),
    );
    if (changed) await notifyBestEffort(this.deps, intent, tenantId);
    return ok({ paymentIntentId, status: intent.status.value, providerCancelled });
  }

  private async cancelAtProvider(intent: PaymentIntent, tenantId: string): Promise<boolean> {
    const reference = intent.pspReference?.value;
    if (reference === undefined) return false; // never opened there
    const paymentIntentId = intent.id.toString();
    try {
      const provider = await this.deps.providers.resolveForExisting(tenantId, intent.provider);
      await provider.cancel(reference, `${paymentIntentId}:cancel`);
      return true;
    } catch (error) {
      // Its message may hold the provider's own text: the name is enough.
      logger.warn("VoidPayment: the provider did not cancel the payment", {
        paymentIntentId,
        provider: intent.provider,
        error: error instanceof Error ? error.name : "UNKNOWN",
      });
      return false;
    }
  }
}

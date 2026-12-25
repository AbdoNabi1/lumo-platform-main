import type { CapturePayment, CapturePaymentInput } from "../application/capture-payment.use-case";
import type {
  CreatePaymentIntent,
  CreatePaymentIntentInput,
} from "../application/create-payment-intent.use-case";
import type { FailPayment, FailPaymentInput } from "../application/fail-payment.use-case";
import type {
  GetPaymentIntent,
  GetPaymentIntentInput,
} from "../application/get-payment-intent.use-case";
import type {
  AdvancePayment,
  AdvancePaymentInput,
  AuthorizePayment,
  AuthorizePaymentInput,
  CapturePaymentLifecycle,
  CreatePaymentIntentLifecycle,
  CreatePaymentIntentLifecycleInput,
  PaymentIntentIdInput,
  CheckRefundInput,
  RefundPaymentLifecycle,
  RefundPaymentLifecycleInput,
  SettleRefundInput,
} from "../application/payment-lifecycle.use-cases";
import type {
  ConfirmCodCollection,
  ConfirmCodCollectionInput,
} from "../application/confirm-cod-collection.use-case";
import type {
  GetMerchantPaymentSettings,
  GetMerchantPaymentSettingsInput,
  UpdateMerchantPaymentSettings,
  UpdateMerchantPaymentSettingsInput,
} from "../application/merchant-payment-settings.use-cases";
import type {
  GetPaymentIntentsByIds,
  GetPaymentIntentsByIdsInput,
} from "../application/get-payment-intents-by-ids.use-case";
import type { RecordWebhook, RecordWebhookInput } from "../application/record-webhook.use-case";
import type {
  VerifyPaymentWebhook,
  VerifyPaymentWebhookInput,
} from "../application/verify-payment-webhook";
import type { RefundPayment, RefundPaymentInput } from "../application/refund-payment.use-case";
import type { VoidPayment } from "../application/void-payment.use-case";
import { type ControllerResponse, present } from "./presenter";

export interface PaymentControllerDeps {
  readonly createPaymentIntent: CreatePaymentIntent;
  readonly capturePayment: CapturePayment;
  readonly failPayment: FailPayment;
  readonly refundPayment: RefundPayment;
  readonly createPaymentIntentLifecycle: CreatePaymentIntentLifecycle;
  readonly advancePayment: AdvancePayment;
  readonly voidPayment: VoidPayment;
  readonly authorizePayment: AuthorizePayment;
  readonly capturePaymentLifecycle: CapturePaymentLifecycle;
  readonly refundPaymentLifecycle: RefundPaymentLifecycle;
  readonly recordWebhook: RecordWebhook;
  readonly getPaymentIntent: GetPaymentIntent;
  readonly getPaymentIntentsByIds: GetPaymentIntentsByIds;
  readonly confirmCodCollection: ConfirmCodCollection;
  readonly getMerchantPaymentSettings: GetMerchantPaymentSettings;
  readonly updateMerchantPaymentSettings: UpdateMerchantPaymentSettings;
  readonly verifyPaymentWebhook: VerifyPaymentWebhook;
}

/** Framework-agnostic interface boundary for payment use-cases (no HTTP server). */
export class PaymentController {
  private readonly deps: PaymentControllerDeps;

  constructor(deps: PaymentControllerDeps) {
    this.deps = deps;
  }

  async createIntent(input: CreatePaymentIntentInput): Promise<ControllerResponse> {
    return present(await this.deps.createPaymentIntent.execute(input), 201);
  }

  async capture(input: CapturePaymentInput): Promise<ControllerResponse> {
    return present(await this.deps.capturePayment.execute(input), 200);
  }

  async fail(input: FailPaymentInput): Promise<ControllerResponse> {
    return present(await this.deps.failPayment.execute(input), 200);
  }

  async refund(input: RefundPaymentInput): Promise<ControllerResponse> {
    return present(await this.deps.refundPayment.execute(input), 200);
  }

  async createIntentLifecycle(
    input: CreatePaymentIntentLifecycleInput,
  ): Promise<ControllerResponse> {
    return present(await this.deps.createPaymentIntentLifecycle.execute(input), 201);
  }

  async advance(input: AdvancePaymentInput): Promise<ControllerResponse> {
    return present(await this.deps.advancePayment.execute(input), 200);
  }

  /** Cancels a payment nobody collected, at the provider too (G-129). 200 also when it was left as it is. */
  async voidIntent(input: PaymentIntentIdInput): Promise<ControllerResponse> {
    return present(await this.deps.voidPayment.execute(input), 200);
  }

  async authorize(input: AuthorizePaymentInput): Promise<ControllerResponse> {
    return present(await this.deps.authorizePayment.execute(input), 200);
  }

  async captureLifecycle(input: PaymentIntentIdInput): Promise<ControllerResponse> {
    return present(await this.deps.capturePaymentLifecycle.execute(input), 200);
  }

  /** 200 = refunded. 202 = sent, not confirmed: NOT success (N9). */
  async refundLifecycle(input: RefundPaymentLifecycleInput): Promise<ControllerResponse> {
    const result = await this.deps.refundPaymentLifecycle.execute(input);
    return present(result, result.ok && result.value.state === "unconfirmed" ? 202 : 200);
  }

  /** Staff say whether an unconfirmed refund was paid (M5). 200 even for "not paid". */
  async settleRefund(input: SettleRefundInput): Promise<ControllerResponse> {
    return present(await this.deps.refundPaymentLifecycle.settleByStaff(input), 200);
  }

  /** Asks the provider again about an unconfirmed refund (N13). Never sends. */
  async checkRefund(input: CheckRefundInput): Promise<ControllerResponse> {
    return present(await this.deps.refundPaymentLifecycle.check(input), 200);
  }

  async recordWebhook(input: RecordWebhookInput): Promise<ControllerResponse> {
    return present(await this.deps.recordWebhook.execute(input), 200);
  }

  async getPaymentIntent(input: GetPaymentIntentInput): Promise<ControllerResponse> {
    return present(await this.deps.getPaymentIntent.execute(input), 200);
  }

  /** Order operations Part 1: many intents' summaries in one read. */
  async getPaymentIntentsByIds(input: GetPaymentIntentsByIdsInput): Promise<ControllerResponse> {
    return present(await this.deps.getPaymentIntentsByIds.execute(input), 200);
  }

  /** The only thing that settles a cash-on-delivery payment (WP-13). */
  async confirmCodCollection(input: ConfirmCodCollectionInput): Promise<ControllerResponse> {
    return present(await this.deps.confirmCodCollection.execute(input), 200);
  }

  async getMerchantPaymentSettings(
    input: GetMerchantPaymentSettingsInput,
  ): Promise<ControllerResponse> {
    return present(await this.deps.getMerchantPaymentSettings.execute(input), 200);
  }

  async updateMerchantPaymentSettings(
    input: UpdateMerchantPaymentSettingsInput,
  ): Promise<ControllerResponse> {
    return present(await this.deps.updateMerchantPaymentSettings.execute(input), 200);
  }

  /** Verifies a webhook against the tenant's own provider credentials; `false` for anything unauthenticated. */
  verifyWebhook(input: VerifyPaymentWebhookInput): Promise<boolean> {
    return this.deps.verifyPaymentWebhook.execute(input);
  }
}

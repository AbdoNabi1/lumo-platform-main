export { wireAdmin } from "./composition";
export {
  createStockCleanupRunner,
  OrderStockCleanup,
  type CleanupOutcome,
  type DispatchCommitOutcome,
  type LockedOrderState,
  type OrderStockCleanupDeps,
  type StockCleanupRunner,
} from "./infrastructure/cross-context/order-stock-cleanup";
export {
  OrderRefundSettlement,
  type OrderRefundSettlementDeps,
  type RefundFact,
  type SettleRefundOutcome,
} from "./infrastructure/cross-context/order-refund-settlement";
export { prismaOrderRefundRestock } from "./infrastructure/cross-context/order-refund-restock";
// The reconcile marker group lives HERE (apps/runtime depends on this package, not the reverse): the returns settlement
// reader and the shipment reconciler share this one definition, so they can never drift apart.
export { SHIPMENT_COMMIT_RECONCILE_GROUP } from "./infrastructure/cross-context/order-shipment-settlement";
export type { AdminWiringDeps, WiredAdmin } from "./composition";
export type { AdminResponse } from "./interfaces/admin-response";
export { ProductsAdminController } from "./interfaces/products.admin-controller";
export { InventoryAdminController } from "./interfaces/inventory.admin-controller";
export { OrdersAdminController } from "./interfaces/orders.admin-controller";
export { CustomersAdminController } from "./interfaces/customers.admin-controller";
export { PricingAdminController } from "./interfaces/pricing.admin-controller";
export { createAdminHttpApi, type AdminHttpDeps } from "./http/server";
// Tracking P2-D9: the lead tracking sweeper pass the worker schedules, and the port the request path emits through.
export { createLeadTrackingSweep, type LeadTrackingSweepDeps } from "./lead-tracking-sweep";
export type {
  LeadTrackingPort,
  LeadTrackingSubject,
  LeadTrackingSweepReport,
} from "@platform/leads";
export type { SignupEmailPort } from "./interfaces/signup-email.port";
export { LoggingSignupEmailAdapter } from "./infrastructure/logging-signup-email-adapter";
// Plan 1C: the platform's one email sender, with a Resend adapter and a logging fallback.
export type { EmailSender } from "./interfaces/email-sender.port";
export { ResendEmailSender } from "./infrastructure/resend-email-sender";
export { ResendStoreEmailProvider } from "./infrastructure/resend-store-email-provider";
export { LoggingEmailSender } from "./infrastructure/logging-email-sender";

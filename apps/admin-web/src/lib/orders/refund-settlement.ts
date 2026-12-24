import type { RefundSettlementAnswer } from "./refund-answer";

/** Wave 3b-2a — what checking or settling an unconfirmed refund answered. Client-safe. */
export type RefundSettlementState =
  | { readonly status: "idle" }
  /** The refund's REAL state, which is not always what staff chose: the provider's answer wins. */
  | ({ readonly status: "settled" } & RefundSettlementAnswer)
  | { readonly status: "error"; readonly message: string };

export const REFUND_NOTE_MAX = 500;

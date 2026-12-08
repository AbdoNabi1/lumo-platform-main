import type { Dictionary } from "@/messages/en";

/**
 * Client-safe merchant status values and labels. Both server pages and `"use client"` files may
 * value-import this module because it reaches nothing server-only (no `@/lib/api/*`, no
 * `next/headers`): the API layer imports it, never the other way round.
 */
export const MERCHANT_STATUSES = ["active", "suspended", "cancelled"] as const;

export type MerchantStatus = (typeof MERCHANT_STATUSES)[number];

export function isMerchantStatus(value: unknown): value is MerchantStatus {
  return typeof value === "string" && (MERCHANT_STATUSES as readonly string[]).includes(value);
}

/** The label of a status in the dictionary's language. */
export function merchantStatusLabel(t: Dictionary, status: MerchantStatus): string {
  return t.merchants.status[status];
}

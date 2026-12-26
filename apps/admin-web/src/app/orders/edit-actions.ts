"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import type { MutationResult } from "@/lib/api/client";
import { previewOrderEdit, saveOrderEdit } from "@/lib/api/order-edit";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import {
  asksNothing,
  CUSTOM_DISCOUNT_MAX_MINOR,
  CUSTOM_DISCOUNT_REASON_MAX,
  isOrderEditPreview,
  isOrderEditShortages,
  ORDER_EDIT_MAX_LINES,
  ORDER_EDIT_REASON_MAX,
  orderEditBlockOf,
  type OrderEditBody,
  type OrderEditChanges,
  type OrderEditPreviewAnswer,
  type OrderEditRefusal,
  type OrderEditSaveState,
} from "@/lib/orders/order-edit";
import { accountRefusal } from "@/lib/returns/account-guard";
import { count, isRecord, uuid } from "@/lib/returns/check";

const MAX_QUANTITY = 9999;
const MAX_AMOUNT_MINOR = 2_147_483_647;

const onlyKeys = (value: Readonly<Record<string, unknown>>, ...keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const units = (value: unknown, min: number): value is number =>
  count(value) && (value as number) >= min && (value as number) <= MAX_QUANTITY;

/** Exactly the terms of a discount: its three keys, a whole value in range and a reason that is trimmed. */
function goodDiscount(terms: unknown): boolean {
  if (terms === undefined || terms === null) return true;
  if (!isRecord(terms) || !onlyKeys(terms, "valueType", "value", "reason")) return false;
  const { valueType, value, reason } = terms;
  const max =
    valueType === "fixed" ? CUSTOM_DISCOUNT_MAX_MINOR : valueType === "percentage" ? 100 : 0;
  return (
    count(value) &&
    (value as number) >= 1 &&
    (value as number) <= max &&
    (reason === null ||
      (typeof reason === "string" &&
        reason !== "" &&
        reason === reason.trim() &&
        reason.length <= CUSTOM_DISCOUNT_REASON_MAX))
  );
}

/** What the page asked, or `null`: nothing that is not exactly an edit is sent. */
function changesFrom(asked: unknown): OrderEditChanges | null {
  if (!isRecord(asked) || !onlyKeys(asked, "lines", "add", "shippingMinor", "discount")) {
    return null;
  }
  const { lines, add, shippingMinor, discount } = asked;
  if (!Array.isArray(lines) || !Array.isArray(add)) return null;
  const goodLine = (line: unknown) =>
    isRecord(line) &&
    onlyKeys(line, "orderItemId", "quantity") &&
    uuid(line["orderItemId"]) &&
    units(line["quantity"], 0);
  const goodAdd = (line: unknown) =>
    isRecord(line) &&
    onlyKeys(line, "productId", "variantId", "quantity") &&
    uuid(line["productId"]) &&
    uuid(line["variantId"]) &&
    units(line["quantity"], 1);
  if (
    !lines.every(goodLine) ||
    !add.every(goodAdd) ||
    lines.length + add.length > ORDER_EDIT_MAX_LINES ||
    !goodDiscount(discount) ||
    (shippingMinor !== undefined &&
      !(count(shippingMinor) && (shippingMinor as number) <= MAX_AMOUNT_MINOR))
  ) {
    return null;
  }
  const changes = asked as unknown as OrderEditChanges;
  return asksNothing(changes) ? null : changes;
}

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function bodyFrom(formData: FormData): OrderEditBody | null {
  let asked: unknown;
  try {
    asked = JSON.parse(field(formData, "changes"));
  } catch {
    return null;
  }
  const changes = changesFrom(asked);
  const attemptId = field(formData, "attemptId");
  const version = field(formData, "orderVersion");
  const total = field(formData, "expectedTotalMinor");
  const reason = field(formData, "reason").trim();
  const notify = formData.get("notifyCustomer");
  if (
    changes === null ||
    !uuid(attemptId) ||
    !/^\d{1,15}$/.test(version) ||
    !/^\d{1,10}$/.test(total) ||
    Number(total) > MAX_AMOUNT_MINOR ||
    reason.length > ORDER_EDIT_REASON_MAX ||
    (notify !== null && notify !== "true" && notify !== "false")
  ) {
    return null;
  }
  return {
    ...changes,
    attemptId,
    orderVersion: Number(version),
    expectedTotalMinor: Number(total),
    ...(reason === "" ? {} : { reason }),
    ...(notify === null ? {} : { notifyCustomer: notify === "true" }),
  };
}

/** The API's refusal as the form reads it, or `null`: it said nothing about what happened. */
function refusalOf(result: MutationResult<unknown>): OrderEditRefusal | null {
  switch (result.outcome) {
    case "ok":
      return null;
    case "unauthorized":
      return { code: "SESSION" };
    case "forbidden":
      return { code: "FORBIDDEN" };
    case "not_found":
      return { code: "ORDER_NOT_FOUND" };
    case "invalid":
      return {
        code: result.code ?? "VALIDATION",
        fields: result.fields.map((issue) => issue.field),
      };
    case "conflict": {
      const body = isRecord(result.body) ? result.body : {};
      const blockedBy = orderEditBlockOf(body["blockedBy"]);
      const preview = body["preview"];
      const shortages = body["shortages"];
      return {
        code: result.code ?? "ORDER_EDIT_CHANGED",
        ...(blockedBy === undefined ? {} : { blockedBy }),
        ...(isOrderEditPreview(preview) ? { preview } : {}),
        ...(isOrderEditShortages(shortages) ? { shortages } : {}),
      };
    }
    case "error":
      return result.code === "ORDER_EDIT_UNAVAILABLE" ? { code: result.code } : null;
  }
}

/** Wave 3b-4a — what an edit would do. It stores nothing, so it revalidates nothing. */
export async function previewOrderEditAction(
  orderId: string,
  asked: unknown,
): Promise<OrderEditPreviewAnswer> {
  const changes = changesFrom(asked);
  if (!uuid(orderId) || changes === null) return { status: "refused", code: "VALIDATION" };
  const result = await previewOrderEdit(orderId, changes).catch(() => null);
  if (result === null) return { status: "failed" };
  if (result.outcome === "ok") return { status: "ok", preview: result.data };
  const refusal = refusalOf(result);
  return refusal === null || refusal.code === "ORDER_EDIT_UNAVAILABLE"
    ? { status: "failed" }
    : { status: "refused", ...refusal };
}

/** Refusals that say nothing about the order: nothing was saved, and it is still what the page shows. */
const ORDER_UNTOUCHED: ReadonlySet<string> = new Set([
  "ORDER_EDIT_UNAVAILABLE",
  "SESSION",
  "FORBIDDEN",
]);

/**
 * Only after an answer that says something about the order. Revalidating reads the edit page again in the same
 * response: with the API away or the session over, that read fails and takes the form, and what was typed, with it.
 */
function orderMoved(orderId: string): void {
  revalidatePath("/orders");
  revalidatePath(`/orders/${orderId}`);
}

/** Saves exactly the previewed edit, once per attempt id. */
export async function saveOrderEditAction(formData: FormData): Promise<OrderEditSaveState> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const t = dictionaryFor(isLocale(stored) ? stored : DEFAULT_LOCALE);
  const orderId = field(formData, "orderId");
  const body = bodyFrom(formData);
  if (!uuid(orderId) || body === null) return { status: "refused", code: "VALIDATION" };
  const account = await accountRefusal(formData, t);
  if (account === "unnamed") return { status: "refused", code: "RELOAD_REQUIRED" };
  if (account !== null) return { status: "refused", code: "ACCOUNT", message: account.message };

  const result = await saveOrderEdit(orderId, body).catch(() => null);
  if (result === null) return { status: "lost" };
  if (result.outcome === "ok") {
    orderMoved(orderId);
    return { status: "saved", outcome: result.data };
  }
  const refusal = refusalOf(result);
  if (refusal === null) return { status: "lost" };
  if (!ORDER_UNTOUCHED.has(refusal.code)) orderMoved(orderId);
  return { status: "refused", ...refusal };
}

import { CheckoutItem, type InventoryValidationPort } from "@platform/checkout";
import type { PageResponse } from "./public-catalog-routes";

export interface StockLine {
  readonly productId: string;
  readonly quantity: number;
  readonly unitPriceAmountMinor: number;
  readonly currency: string;
  readonly merchandise?:
    | {
        readonly variantId: string;
        readonly sku: string;
        readonly title: string;
        readonly variantTitle: string | null;
      }
    | undefined;
}

export async function checkLineStock(
  validation: InventoryValidationPort,
  tenantId: string,
  line: StockLine,
): Promise<{ kind: "invalid" } | { kind: "fits" } | { kind: "short"; available: number }> {
  const merchandise = line.merchandise;
  const item = CheckoutItem.create(
    line.productId,
    line.quantity,
    line.unitPriceAmountMinor,
    line.currency,
    merchandise === undefined
      ? undefined
      : {
          variantRef: merchandise.variantId,
          sku: merchandise.sku,
          title: merchandise.title,
          variantTitle: merchandise.variantTitle,
        },
  );
  if (!item.ok) return { kind: "invalid" };
  const result = await validation.validate([item.value], tenantId);
  if (result.valid) return { kind: "fits" };
  return { kind: "short", available: result.lines?.[0]?.available ?? 0 };
}

export function stockLimitResponse(available: number, held: number): PageResponse {
  return {
    status: 422,
    body: {
      code: "VALIDATION",
      message: "Cart limit exceeded",
      retryable: false,
      fields: [
        {
          field: "quantity",
          message: `Only ${available} available`,
          code: "INSUFFICIENT_STOCK",
          available,
          inCart: held,
        },
      ],
    },
  };
}

export function unverifiableLineResponse(): PageResponse {
  return {
    status: 422,
    body: {
      code: "VALIDATION",
      message: "Invalid cart line",
      retryable: false,
      fields: [{ field: "quantity", message: "Unable to validate cart line" }],
    },
  };
}

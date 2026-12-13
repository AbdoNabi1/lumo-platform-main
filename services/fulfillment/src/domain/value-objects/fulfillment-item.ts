import { type ProductRef, ValidationError, ValueObject } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";

/** Maximum length of an order-line / variant reference carried on a fulfilment item. */
export const FULFILLMENT_ITEM_REF_MAX_LENGTH = 200;

interface FulfillmentItemProps {
  readonly productRef: ProductRef;
  readonly quantity: number;
  readonly orderItemRef?: string;
  readonly variantRef?: string;
}

/** Optional references tying an item to the exact order line / stock variant it ships. */
export interface FulfillmentItemRefs {
  readonly orderItemRef?: string | undefined;
  readonly variantRef?: string | undefined;
}

function normalizeRef(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * An immutable snapshot of what must be fulfilled for one order line — a bare product reference
 * plus quantity, and (wave 3b-1b) the optional order-line / variant references that let stock be
 * committed against the exact line. No price/tax data — Fulfillment never prices, only ships.
 */
export class FulfillmentItem extends ValueObject<FulfillmentItemProps> {
  static create(
    productRef: ProductRef,
    quantity: number,
    refs: FulfillmentItemRefs = {},
  ): Result<FulfillmentItem, ValidationError> {
    if (!Number.isInteger(quantity) || quantity <= 0) {
      return err(
        new ValidationError("Invalid fulfillment item", [
          { field: "quantity", message: "must be a positive integer" },
        ]),
      );
    }
    const orderItemRef = normalizeRef(refs.orderItemRef);
    const variantRef = normalizeRef(refs.variantRef);
    const tooLong: { field: string; message: string }[] = [];
    if (orderItemRef !== undefined && orderItemRef.length > FULFILLMENT_ITEM_REF_MAX_LENGTH) {
      tooLong.push({
        field: "orderItemRef",
        message: `must be at most ${FULFILLMENT_ITEM_REF_MAX_LENGTH} characters`,
      });
    }
    if (variantRef !== undefined && variantRef.length > FULFILLMENT_ITEM_REF_MAX_LENGTH) {
      tooLong.push({
        field: "variantRef",
        message: `must be at most ${FULFILLMENT_ITEM_REF_MAX_LENGTH} characters`,
      });
    }
    if (tooLong.length > 0) return err(new ValidationError("Invalid fulfillment item", tooLong));
    return ok(
      new FulfillmentItem({
        productRef,
        quantity,
        ...(orderItemRef === undefined ? {} : { orderItemRef }),
        ...(variantRef === undefined ? {} : { variantRef }),
      }),
    );
  }

  get productRef(): ProductRef {
    return this.props.productRef;
  }

  get quantity(): number {
    return this.props.quantity;
  }

  /** The order line this item ships (`undefined` on legacy rows and old clients). */
  get orderItemRef(): string | undefined {
    return this.props.orderItemRef;
  }

  /** The stock variant of the order line, when known (`undefined` on legacy rows). */
  get variantRef(): string | undefined {
    return this.props.variantRef;
  }
}

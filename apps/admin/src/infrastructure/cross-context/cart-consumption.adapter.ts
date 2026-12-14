import type { Cart, CartController } from "@platform/cart";
import type {
  CartConsumptionPort,
  CartSnapshotPort,
  CartSnapshotState,
  CheckoutItem,
} from "@platform/checkout";

type ConsumeInput = Parameters<CartConsumptionPort["consume"]>[0];
type SnapshotInput = Parameters<CartSnapshotPort["check"]>[0];

const messageOf = (body: unknown): string => {
  const message = (body as { readonly message?: unknown } | null)?.message;
  return typeof message === "string" ? message : "";
};

/** A draft/invoice checkout's synthetic cart ref (`draftCartRef`) names no cart at all. */
const isDraftCartRef = (cartRef: string): boolean => cartRef.startsWith("draft:");

/** One line as an order sees it: product, variant (null for a legacy line) and quantity. */
const lineKey = (productId: string, variantId: string | null, quantity: number): string =>
  JSON.stringify([productId, variantId, quantity]);

const cartKeys = (cart: Cart): readonly string[] =>
  cart.items.map((line) =>
    lineKey(line.productRef.value, line.variantRef ?? null, line.quantity.value),
  );

const itemKeys = (items: readonly CheckoutItem[]): readonly string[] =>
  items.map((line) => lineKey(line.productRef, line.variantRef ?? null, line.quantity));

/** Equal as unordered multisets, and never equal when there are no lines at all. */
const sameLines = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length === 0 || left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((key, index) => key === b[index]);
};

/**
 * Real `CartConsumptionPort` and `CartSnapshotPort` (SF-1: D1, A1, A5b) over `@platform/cart`.
 *
 * `consume`: the order is placed, so the shopper's cart goes to `checked_out` through Cart's own
 * `CheckOutCart` (via `CartController.checkOut`). It only consumes a cart the placing session owns.
 * "Already checked out" is the goal reached, not a failure. Everything else Cart refuses is thrown (no
 * body text in the message) so Checkout logs `checkout.cart_consume_failed` and carries on.
 *
 * `check`: before a guest order is placed, is the cart the checkout was started from still the
 * session's own ACTIVE cart, holding exactly the checkout's lines? The cart is read in the caller's
 * tenant and its owner is compared BEFORE its status is looked at: an unknown, foreign-tenant and
 * foreign-session cart are all `missing`, so the answer never reveals whether someone else's cart
 * exists or what state it is in. An infrastructure failure throws (no cart data in the message) and the
 * caller fails closed.
 */
export class CartConsumptionAdapter implements CartConsumptionPort, CartSnapshotPort {
  private readonly carts: Pick<CartController, "get" | "checkOut">;

  constructor(carts: Pick<CartController, "get" | "checkOut">) {
    this.carts = carts;
  }

  async consume(input: ConsumeInput): Promise<void> {
    if (isDraftCartRef(input.cartRef)) return;
    const found = await this.carts.get({ tenantId: input.tenantId, cartId: input.cartRef });
    if (found.status !== 200) {
      throw new Error(`CartConsumptionAdapter: cart not readable (status ${found.status})`);
    }
    const cart = found.body as Cart;
    if (cart.sessionRef !== input.sessionRef) {
      throw new Error("CartConsumptionAdapter: the cart is not the placing session's");
    }
    if (cart.status === "checked_out") return;
    const response = await this.carts.checkOut({
      tenantId: input.tenantId,
      cartId: input.cartRef,
    });
    if (response.status === 200) return;
    if (response.status === 409 && messageOf(response.body).startsWith("Cart is checked_out")) {
      return;
    }
    throw new Error(
      `CartConsumptionAdapter: Cart refused the check-out (status ${response.status})`,
    );
  }

  async check(input: SnapshotInput): Promise<CartSnapshotState> {
    if (isDraftCartRef(input.cartRef)) return "missing";
    const found = await this.carts.get({ tenantId: input.tenantId, cartId: input.cartRef });
    if (found.status === 404) return "missing";
    if (found.status !== 200) {
      throw new Error(`CartConsumptionAdapter: cart not readable (status ${found.status})`);
    }
    const cart = found.body as Cart;
    if (cart.sessionRef !== input.sessionRef) return "missing";
    if (cart.status !== "active") return "inactive";
    return sameLines(cartKeys(cart), itemKeys(input.items)) ? "match" : "changed";
  }
}

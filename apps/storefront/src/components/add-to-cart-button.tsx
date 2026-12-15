"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { Button } from "@platform/ui";
import { addToCart } from "@/app/(store)/cart/actions";
import { markCartWritten, notifyCartChanged, setCartCountClient } from "@/lib/cart-count";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { IsolatedText } from "./isolated-text";
import type { Dictionary } from "@/messages/en";
import { usePreviewMode } from "./preview-mode";

/**
 * The storefront's guest add-to-cart entry point (Task 9). Fixed quantity of 1 — no quantity
 * selector on Product Detail/Collection, per the phase's own minimalism instruction; quantity is
 * adjustable afterwards on `/cart`. Calls the `addToCart` Server Action directly, which derives (or
 * mints) the guest session from the HttpOnly cookie server-side — this component never sees or
 * handles a `sessionRef`.
 */
export function AddToCartButton({
  productId,
  productName = "",
  locale = "en",
  soldOut = false,
  variantId,
  outOfStock,
  sellableWhenOutOfStock,
  t,
}: {
  readonly productId: string;
  readonly productName?: string;
  readonly locale?: Locale;
  readonly soldOut?: boolean;
  /** Plan 2A: the variant being bought; omitted only for a product the server can default (one variant). */
  readonly variantId?: string;
  readonly outOfStock: boolean;
  /** Plan 2B-1: the variant sells past zero, so no stock snapshot is sent with the add. */
  readonly sellableWhenOutOfStock?: boolean | undefined;
  readonly t: Dictionary;
}) {
  const preview = usePreviewMode();
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<
    "idle" | "ok" | "unavailable" | "choose-variant" | "limit" | "error"
  >("idle");
  /** Wave 2a: the shop's add-to-cart limit, as the server worded it. */
  const [limitMessage, setLimitMessage] = useState<string | null>(null);
  const [stockMessage, setStockMessage] = useState<{ available: number; inCart: number } | null>(
    null,
  );

  function onClick(): void {
    startTransition(async () => {
      const response =
        sellableWhenOutOfStock === true
          ? await addToCart(productId, 1, variantId, true)
          : await addToCart(productId, 1, variantId);
      if (response.ok) {
        // The action does not touch the count cookie (a server cookie write would render this page
        // again): record the count it returned here, the same way completing a checkout does. Either
        // way this is a cart write, so the stamp rises: a /cart that Next cached before it is stale.
        if (typeof response.cartCount === "number") setCartCountClient(response.cartCount);
        else {
          markCartWritten();
          notifyCartChanged();
        }
        setResult("ok");
        return;
      }
      if (response.reason === "limit") {
        setStockMessage(
          response.available !== undefined && response.inCart !== undefined
            ? { available: response.available, inCart: response.inCart }
            : null,
        );
        const limit = response.message === undefined ? null : /\d+/.exec(response.message)?.[0];
        setLimitMessage(
          limit === undefined || limit === null
            ? (response.message ?? null)
            : t.cart.lineLimit.replace("{limit}", limit),
        );
        setResult("limit");
      } else if (response.reason === "unavailable") setResult("unavailable");
      else if (response.reason === "choose-variant") setResult("choose-variant");
      else setResult("error");
    });
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        type="button"
        size="sm"
        disabled={outOfStock || isPending || preview.active}
        loading={isPending}
        onClick={onClick}
      >
        {isPending
          ? t.product.addingToCart
          : soldOut
            ? t.product.stock.soldOut
            : t.product.addToCart}
      </Button>
      {/* Ruling 15: a preview is view-only (the middleware refuses its POSTs anyway). */}
      {preview.active && <p className="text-muted-foreground text-xs">{t.preview.unavailable}</p>}
      {result === "ok" && (
        <p className="text-muted-foreground text-xs">
          {t.product.addedToCart}{" "}
          <Link href="/cart" className="text-foreground underline">
            {t.product.viewCart}
          </Link>
        </p>
      )}
      {result === "unavailable" && (
        <p className="text-destructive text-xs">{t.product.addToCartUnavailable}</p>
      )}
      {result === "limit" && (
        <p className="text-destructive text-xs">
          {stockMessage === null ? (
            (limitMessage ?? t.product.addToCartError)
          ) : stockMessage.available > 0 && stockMessage.inCart < stockMessage.available ? (
            t.cart.limit.onlyN.replace("{count}", formatNumber(locale, stockMessage.available))
          ) : (
            <IsolatedText
              template={
                stockMessage.available === 0 ? t.cart.limit.soldOut : t.cart.limit.cantAddMore
              }
              token="{title}"
              value={productName}
            />
          )}
        </p>
      )}
      {result === "choose-variant" && (
        <p className="text-destructive text-xs">{t.product.chooseVariant}</p>
      )}
      {result === "error" && <p className="text-destructive text-xs">{t.product.addToCartError}</p>}
    </div>
  );
}

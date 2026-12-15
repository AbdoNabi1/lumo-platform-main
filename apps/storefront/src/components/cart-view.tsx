"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { Badge, Button, Card, CardContent, CardFooter, CardHeader, CardTitle } from "@platform/ui";
import {
  changeQuantity,
  clearCart,
  removeItem,
  type CartActionResult,
} from "@/app/(store)/cart/actions";
import { startCheckout } from "@/app/(store)/checkout/actions";
import { LineThumb } from "./line-thumb";
import { IsolatedText } from "./isolated-text";
import { LoginRequiredNotice } from "./login-required-notice";
import {
  DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
  type PublicCheckoutSettings,
} from "@/lib/checkout-settings-model";
import { markCartWritten, notifyCartChanged } from "@/lib/cart-count";
import { formatCurrency, formatNumber } from "@/lib/format";
import type { ResolvedCartLine } from "@/lib/cart";
import type { Locale } from "@/lib/i18n";
import type { CartSummary } from "@/lib/runtime-api";
import type { Dictionary } from "@/messages/en";

/** Looks up the cart's status label, falling back to the raw status for any value not in the dictionary. */
function cartStatusLabel(status: string, t: Dictionary): string {
  const labels: Readonly<Record<string, string>> = t.cart.status;
  return labels[status] ?? status;
}

/** Maps a failed mutation's reason to the dictionary body copy for the "API error" / "ownership error" states (Task 8). */
function errorBody(
  reason: "unavailable" | "choose-variant" | "ownership" | "network",
  t: Dictionary,
): string {
  if (reason === "ownership") return t.cart.ownershipErrorBody;
  return t.cart.networkErrorBody;
}

/** What identifies a line in the UI: its variant when it has one, else its product (a legacy line). */
function lineKey(line: ResolvedCartLine): string {
  return line.variantId ?? line.productId;
}

/**
 * Renders the caller's current cart: its lines (name/slug from Catalog when resolvable, quantity
 * stepper, unit price, line total, remove) and its subtotal, plus a clear-cart action (Task 8).
 * Client Component — every line is interactive, so the whole view is one, rather than splitting
 * off a small island per control.
 */
export function CartView({
  cart,
  lines,
  t,
  locale,
  settings = DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
  stockCaps = {},
}: {
  readonly cart: CartSummary;
  readonly lines: readonly ResolvedCartLine[];
  readonly t: Dictionary;
  readonly locale: Locale;
  /** Wave 2a: the shop's add-to-cart limit and whether it takes sign-ups; the defaults are today's cart. */
  readonly settings?: PublicCheckoutSettings;
  readonly stockCaps?: Readonly<Record<string, number>>;
}) {
  const lineLimit = settings.cartLineLimit;
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [pendingLineKey, setPendingLineKey] = useState<string | null>(null);
  const [pendingClear, setPendingClear] = useState(false);
  const [pendingCheckout, setPendingCheckout] = useState(false);
  const [error, setError] = useState<
    "unavailable" | "choose-variant" | "ownership" | "network" | null
  >(null);
  const [checkoutError, setCheckoutError] = useState(false);
  const [cartConflict, setCartConflict] = useState(false);
  /** Wave 2a: what the shop's add-to-cart limit said about the last change, worded for the shopper. */
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const [stockNotice, setStockNotice] = useState<{
    key: string;
    available: number;
    inCart: number;
  } | null>(null);
  /** Wave 2a: the shop only takes orders from signed-in customers. */
  const [loginRequired, setLoginRequired] = useState(false);

  /** "You can add up to 3 of this item", in the page's language; the server's own words if no number is found. */
  function limitText(serverMessage: string | undefined): string {
    const found = serverMessage === undefined ? null : /\d+/.exec(serverMessage)?.[0];
    const limit = found ?? (lineLimit === null ? null : String(lineLimit));
    if (limit === null) return serverMessage ?? t.cart.networkErrorBody;
    return t.cart.lineLimit.replace("{limit}", formatNumber(locale, Number(limit)));
  }

  function afterMutation(result: CartActionResult, attemptedLine?: ResolvedCartLine): void {
    setPendingLineKey(null);
    setPendingClear(false);
    if (!result.ok) {
      if (result.reason === "limit") {
        setError(null);
        if (
          attemptedLine !== undefined &&
          result.available !== undefined &&
          result.inCart !== undefined
        ) {
          setStockNotice({
            key: lineKey(attemptedLine),
            available: result.available,
            inCart: result.inCart,
          });
          setLimitNotice(null);
        } else {
          setStockNotice(null);
          setLimitNotice(limitText(result.message));
        }
        return;
      }
      setLimitNotice(null);
      setStockNotice(null);
      setError(result.reason === "unavailable" ? "network" : result.reason);
      return;
    }
    setError(null);
    setLimitNotice(null);
    setStockNotice(null);
    notifyCartChanged();
  }

  // Quantity, remove and clear are cart writes: the stamp rises BEFORE the action is sent, so the
  // request carries it and the page the action re-renders is rendered under it (see CartFreshness).
  function onQuantityChange(line: ResolvedCartLine, nextQuantity: number): void {
    if (nextQuantity < 1) return;
    setPendingLineKey(lineKey(line));
    markCartWritten();
    startTransition(async () => {
      afterMutation(
        await changeQuantity(cart.id, line.productId, nextQuantity, line.variantId ?? undefined),
        line,
      );
    });
  }

  function onRemove(line: ResolvedCartLine): void {
    setPendingLineKey(lineKey(line));
    markCartWritten();
    startTransition(async () => {
      afterMutation(await removeItem(cart.id, line.productId, line.variantId ?? undefined));
    });
  }

  function onClear(): void {
    setPendingClear(true);
    markCartWritten();
    startTransition(async () => {
      afterMutation(await clearCart(cart.id));
    });
  }

  function onProceedToCheckout(): void {
    setPendingCheckout(true);
    startTransition(async () => {
      const result = await startCheckout(cart.id);
      setPendingCheckout(false);
      if (!result.ok) {
        const over = result.fields?.find((entry) => entry.field === "quantity");
        setCartConflict(result.reason === "cart-conflict");
        setLoginRequired(result.reason === "login-required");
        setLimitNotice(over === undefined ? null : limitText(over.message));
        setCheckoutError(
          result.reason !== "login-required" &&
            result.reason !== "cart-conflict" &&
            over === undefined,
        );
        return;
      }
      setCheckoutError(false);
      setCartConflict(false);
      setLoginRequired(false);
      setLimitNotice(null);
      router.push("/checkout");
    });
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <h1>
          <CardTitle as="div">{t.cart.title}</CardTitle>
        </h1>
        <div className="flex items-center gap-2">
          <span className="text-muted-foreground text-sm">
            {t.cart.itemCount.replace("{count}", formatNumber(locale, lines.length))}
          </span>
          {cart.status !== "active" && (
            <Badge variant="neutral">{cartStatusLabel(cart.status, t)}</Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {limitNotice !== null && (
          <p role="alert" className="text-destructive text-sm">
            {limitNotice}
          </p>
        )}
        {error !== null && (
          <div
            role="alert"
            className="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-sm"
          >
            <p className="font-medium">{t.cart.mutationErrorTitle}</p>
            <p>{errorBody(error, t)}</p>
          </div>
        )}
        <ul className="flex flex-col gap-2">
          {lines.map((line) => {
            const linePending = isPending && pendingLineKey === lineKey(line);
            const stockCap = stockCaps[lineKey(line)];
            const stockBinds =
              stockCap !== undefined && (lineLimit === null || stockCap <= lineLimit);
            const atStockCap = stockBinds && line.quantity >= stockCap;
            return (
              <li
                key={lineKey(line)}
                className="border-border flex flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm"
              >
                <LineThumb
                  url={line.imageUrl}
                  alt={line.name ?? t.cart.productUnavailable}
                  size={64}
                  noImageLabel={t.product.gallery.noImage}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  {line.slug !== null ? (
                    <Link href={`/products/${line.slug}`} className="font-medium hover:underline">
                      {line.name}
                    </Link>
                  ) : (
                    <span className="font-medium">{line.name ?? t.cart.productUnavailable}</span>
                  )}
                  {line.variantTitle !== null && (
                    <span className="text-muted-foreground text-xs">{line.variantTitle}</span>
                  )}
                  {stockNotice?.key === lineKey(line) && (
                    <p role="alert" className="text-destructive break-words text-xs">
                      {stockNotice.available > 0 && stockNotice.inCart < stockNotice.available ? (
                        t.cart.limit.onlyN.replace(
                          "{count}",
                          formatNumber(locale, stockNotice.available),
                        )
                      ) : (
                        <IsolatedText
                          template={
                            stockNotice.available === 0
                              ? t.cart.limit.soldOut
                              : t.cart.limit.cantAddMore
                          }
                          token="{title}"
                          value={line.name ?? t.cart.productUnavailable}
                        />
                      )}
                    </p>
                  )}
                  {atStockCap && (
                    <p className="text-destructive break-words text-xs" role="status">
                      {stockCap === 0 ? (
                        <IsolatedText
                          template={t.cart.limit.soldOut}
                          token="{title}"
                          value={line.name ?? t.cart.productUnavailable}
                        />
                      ) : (
                        t.cart.limit.onlyN.replace("{count}", formatNumber(locale, stockCap))
                      )}
                    </p>
                  )}
                  <span className="text-muted-foreground text-xs">
                    {t.cart.unitPrice.replace(
                      "{price}",
                      formatCurrency(locale, line.unitPriceAmountMinor, line.currency),
                    )}
                  </span>
                </div>
                <div className="flex items-center gap-3">
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label={t.cart.decreaseQuantity}
                      disabled={linePending || line.quantity <= 1}
                      onClick={() => onQuantityChange(line, line.quantity - 1)}
                    >
                      <MinusIcon aria-hidden="true" />
                    </Button>
                    <span aria-live="polite" className="w-6 text-center tabular-nums">
                      {linePending ? "…" : formatNumber(locale, line.quantity)}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      aria-label={t.cart.increaseQuantity}
                      disabled={
                        linePending ||
                        atStockCap ||
                        (lineLimit !== null && line.quantity >= lineLimit)
                      }
                      onClick={() => onQuantityChange(line, line.quantity + 1)}
                    >
                      <PlusIcon aria-hidden="true" />
                    </Button>
                  </div>
                  <span className="w-20 text-end font-medium">
                    {formatCurrency(locale, line.lineTotalAmountMinor, line.currency)}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={t.cart.remove}
                    disabled={linePending}
                    onClick={() => onRemove(line)}
                  >
                    <XIcon aria-hidden="true" />
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
      <CardFooter className="flex flex-col items-stretch gap-3">
        <div className="flex items-center justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isPending || lines.length === 0}
            onClick={onClear}
          >
            {pendingClear && isPending ? t.cart.clearing : t.cart.clearCart}
          </Button>
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold">{t.cart.subtotal}</span>
            <span className="text-base font-semibold">
              {formatCurrency(locale, cart.subtotalAmountMinor, cart.currency)}
            </span>
          </div>
        </div>
        {checkoutError && <p className="text-destructive text-xs">{t.cart.checkoutErrorBody}</p>}
        {cartConflict && (
          <p role="alert" className="text-destructive text-xs">
            {t.checkout.cartConflict}{" "}
            <a href="/cart" className="font-medium underline">
              {t.checkout.backToCart}
            </a>
          </p>
        )}
        {loginRequired && (
          <LoginRequiredNotice t={t} showRegister={settings.accountsMode !== "disabled"} />
        )}
        <Button
          type="button"
          disabled={isPending || lines.length === 0}
          loading={pendingCheckout && isPending}
          onClick={onProceedToCheckout}
        >
          {pendingCheckout && isPending ? t.cart.startingCheckout : t.cart.proceedToCheckout}
        </Button>
      </CardFooter>
    </Card>
  );
}

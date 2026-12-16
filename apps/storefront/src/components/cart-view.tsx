"use client";

import { useLayoutEffect, useRef, useState, useTransition } from "react";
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
import { CartConflictNotice, CartConflictProvider, useCartConflict } from "./cart-conflict-notice";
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
type CartViewProps = {
  readonly cart: CartSummary;
  readonly lines: readonly ResolvedCartLine[];
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly settings?: PublicCheckoutSettings;
  readonly stockCaps?: Readonly<Record<string, number>>;
};

export function CartView(props: CartViewProps) {
  const conflict = useCartConflict();
  if (conflict === null) {
    return (
      <CartConflictProvider>
        <CartConflictNotice t={props.t} />
        <CartViewForCart key={props.cart.id} {...props} />
      </CartConflictProvider>
    );
  }
  return <CartViewForCart key={props.cart.id} {...props} />;
}

function CartViewForCart({
  cart,
  lines,
  t,
  locale,
  settings = DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
  stockCaps = {},
}: CartViewProps) {
  const lineLimit = settings.cartLineLimit;
  const router = useRouter();
  const conflict = useCartConflict()!;
  const [isPending, startTransition] = useTransition();
  const pendingRef = useRef(new Map<string, object>());
  const [pendingLines, setPendingLines] = useState<ReadonlyMap<string, object>>(new Map());
  const mounted = useRef(false);
  const [pendingClear, setPendingClear] = useState(false);
  const [pendingCheckout, setPendingCheckout] = useState(false);
  const [error, setError] = useState<
    "unavailable" | "choose-variant" | "ownership" | "network" | null
  >(null);
  const [checkoutError, setCheckoutError] = useState(false);

  /** Wave 2a: what the shop's add-to-cart limit said about the last change, worded for the shopper. */
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const [stockNotices, setStockNotices] = useState<
    ReadonlyMap<
      string,
      {
        available: number;
        inCart: number;
      }
    >
  >(new Map());
  /** Wave 2a: the shop only takes orders from signed-in customers. */
  const [loginRequired, setLoginRequired] = useState(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A retired line's pending token and feedback cannot attach to a later incarnation of its key.
  useLayoutEffect(() => {
    const current = new Set(lines.map(lineKey));
    let changed = false;
    for (const key of pendingRef.current.keys()) {
      if (!current.has(key)) {
        pendingRef.current.delete(key);
        changed = true;
      }
    }
    if (changed) setPendingLines(new Map(pendingRef.current));
    setStockNotices((previous) => {
      if ([...previous.keys()].every((key) => current.has(key))) return previous;
      return new Map([...previous].filter(([key]) => current.has(key)));
    });
  }, [lines]);

  /** "You can add up to 3 of this item", in the page's language; the server's own words if no number is found. */
  function limitText(serverMessage: string | undefined): string {
    const found = serverMessage === undefined ? null : /\d+/.exec(serverMessage)?.[0];
    const limit = found ?? (lineLimit === null ? null : String(lineLimit));
    if (limit === null) return serverMessage ?? t.cart.networkErrorBody;
    return t.cart.lineLimit.replace("{limit}", formatNumber(locale, Number(limit)));
  }

  function afterMutation(result: CartActionResult, attemptedKey?: string): void {
    if (!result.ok) {
      if (result.reason === "limit") {
        setError(null);
        if (
          attemptedKey !== undefined &&
          result.available !== undefined &&
          result.inCart !== undefined
        ) {
          setStockNotices((previous) =>
            new Map(previous).set(attemptedKey, {
              available: result.available!,
              inCart: result.inCart!,
            }),
          );
          setLimitNotice(null);
        } else {
          setLimitNotice(limitText(result.message));
        }
        return;
      }
      setLimitNotice(null);

      setError(result.reason === "unavailable" ? "network" : result.reason);
      return;
    }
    setError(null);
    setLimitNotice(null);
    setStockNotices((previous) => {
      if (attemptedKey === undefined) return new Map();
      const next = new Map(previous);
      next.delete(attemptedKey);
      return next;
    });
  }

  // Quantity, remove and clear are cart writes: the stamp rises BEFORE the action is sent, so the
  // request carries it and the page the action re-renders is rendered under it (see CartFreshness).
  function onQuantityChange(line: ResolvedCartLine, nextQuantity: number): void {
    if (nextQuantity < 1) return;
    const key = lineKey(line);
    if (pendingRef.current.has(key) || pendingClear || pendingCheckout) return;
    const token = {};
    pendingRef.current.set(key, token);
    setPendingLines(new Map(pendingRef.current));
    markCartWritten();
    startTransition(async () => {
      const result = await changeQuantity(
        cart.id,
        line.productId,
        nextQuantity,
        line.variantId ?? undefined,
      );
      if (result.ok) notifyCartChanged();
      if (!mounted.current || pendingRef.current.get(key) !== token) return;
      pendingRef.current.delete(key);
      setPendingLines(new Map(pendingRef.current));
      afterMutation(result, key);
    });
  }

  function onRemove(line: ResolvedCartLine): void {
    const key = lineKey(line);
    if (pendingRef.current.has(key) || pendingClear || pendingCheckout) return;
    const token = {};
    pendingRef.current.set(key, token);
    setPendingLines(new Map(pendingRef.current));
    markCartWritten();
    startTransition(async () => {
      const result = await removeItem(cart.id, line.productId, line.variantId ?? undefined);
      if (result.ok) notifyCartChanged();
      if (!mounted.current || pendingRef.current.get(key) !== token) return;
      pendingRef.current.delete(key);
      setPendingLines(new Map(pendingRef.current));
      afterMutation(result, key);
    });
  }

  function onClear(): void {
    if (pendingRef.current.size > 0 || pendingClear || pendingCheckout) return;
    setPendingClear(true);
    markCartWritten();
    startTransition(async () => {
      const result = await clearCart(cart.id);
      if (result.ok) notifyCartChanged();
      if (!mounted.current) return;
      setPendingClear(false);
      afterMutation(result);
    });
  }

  function onProceedToCheckout(): void {
    if (pendingRef.current.size > 0 || pendingClear || pendingCheckout) return;
    const attempt = conflict.begin();
    setPendingCheckout(true);
    startTransition(async () => {
      const result = await startCheckout(cart.id);
      if (!conflict.finish(attempt, !result.ok && result.reason === "cart-conflict")) return;
      if (!mounted.current) return;
      setPendingCheckout(false);
      if (!result.ok) {
        const over = result.fields?.find((entry) => entry.field === "quantity");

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
            const linePending = pendingLines.has(lineKey(line));
            const stockNotice = stockNotices.get(lineKey(line));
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
                  {stockNotice !== undefined && (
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
                      disabled={
                        linePending || pendingClear || pendingCheckout || line.quantity <= 1
                      }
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
                        pendingClear ||
                        pendingCheckout ||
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
                    disabled={linePending || pendingClear || pendingCheckout}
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
            disabled={
              isPending ||
              pendingLines.size > 0 ||
              pendingClear ||
              pendingCheckout ||
              lines.length === 0
            }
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

        {loginRequired && (
          <LoginRequiredNotice t={t} showRegister={settings.accountsMode !== "disabled"} />
        )}
        <Button
          type="button"
          disabled={
            isPending ||
            pendingLines.size > 0 ||
            pendingClear ||
            pendingCheckout ||
            lines.length === 0
          }
          loading={pendingCheckout && isPending}
          onClick={onProceedToCheckout}
        >
          {pendingCheckout && isPending ? t.cart.startingCheckout : t.cart.proceedToCheckout}
        </Button>
      </CardFooter>
    </Card>
  );
}

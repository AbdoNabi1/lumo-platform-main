"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@platform/ui";
import { loadAdjustmentsAction } from "@/app/inventory/actions";
import type { InventoryAdjustmentDto } from "@/lib/api/inventory";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { staffLabel } from "@/lib/staff-label";
import type { Dictionary } from "@/messages/en";
import { useStockDrafts } from "./stock-draft-context";

/** The rows the page shows, so the drawer can title itself (a lookup, never a fetch). */
export interface HistoryRow {
  readonly productId: string;
  readonly variantId: string;
  readonly productTitle: string;
  readonly variantTitle: string | null;
}

type Load =
  | { readonly phase: "loading" }
  | { readonly phase: "error"; readonly unauthorized: boolean }
  | { readonly phase: "ready" };

function formatWhen(locale: Locale, iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The kinds that name an order, and the phrase of each. */
const ORDER_PHRASES = {
  order_shipment: "orderShipment",
  order_return: "orderReturn",
  order_refund: "orderRefund",
} as const;
const namesOrder = (kind: InventoryAdjustmentDto["kind"]): kind is keyof typeof ORDER_PHRASES =>
  kind in ORDER_PHRASES;

/**
 * "Shipped — order #1042", "Returned — order #1042" or "Refunded — order #1042", the whole phrase a link to the order when the API gave a real
 * order id and a number; the plain word when the number is missing (never invented). The number is isolated with `bdi`
 * so it reads correctly inside Arabic text.
 */
function OrderRowLabel({
  entry,
  kind,
  copy,
  onNavigate,
}: {
  readonly entry: InventoryAdjustmentDto;
  readonly kind: keyof typeof ORDER_PHRASES;
  readonly copy: Dictionary["adjustmentHistory"];
  readonly onNavigate: () => void;
}) {
  const number = entry.orderNumber;
  if (number === undefined || number.length === 0) return <>{copy.kinds[kind]}</>;
  const phrase = copy[ORDER_PHRASES[kind]];
  const [before = "", after = ""] = phrase.split("{number}");
  const label = (
    <>
      {before}
      <bdi dir="auto">{number}</bdi>
      {after}
    </>
  );
  if (entry.orderRef === undefined || !UUID.test(entry.orderRef)) return label;
  return (
    <Link
      href={`/orders/${entry.orderRef}`}
      onClick={onNavigate}
      className="underline underline-offset-2"
    >
      {label}
    </Link>
  );
}

/** "+3" / "−2" / "0" with the locale's digits; the sign is explicit so the direction is never ambiguous. */
function formatDelta(locale: Locale, delta: number): string {
  return new Intl.NumberFormat(locale, { signDisplay: "exceptZero" }).format(delta);
}

/**
 * The adjustment-history drawer of ONE variant (`GET /inventory/adjustments?productId&variantId`), newest
 * first, with Load more on the history cursor. It shows the date, what happened, the reason, the change,
 * On hand afterwards, the location and who did it by name — "Staff" when the account is gone, "System" for a
 * shipped-order row. The stored reason of a shipped or returned row is a compatibility value and is never shown; a
 * returned row names the staff member who accepted the return. Ids and emails never appear. Open/closed lives in the draft provider so a table refresh does not close it.
 */
export function AdjustmentHistoryDrawer({
  rows,
  locations,
  locale,
  t,
}: {
  readonly rows: readonly HistoryRow[];
  readonly locations: ReadonlyMap<string, string>;
  readonly locale: Locale;
  readonly t: Dictionary;
}) {
  const { state, closeDrawer } = useStockDrafts();
  const copy = t.adjustmentHistory;
  const stock = t.stockAdjust;
  const active = state.activeDrawer;
  const [items, setItems] = useState<readonly InventoryAdjustmentDto[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [load, setLoad] = useState<Load>({ phase: "ready" });
  // Only the newest request may write: a slow reply for a variant that is no longer open is dropped.
  const requestRef = useRef(0);

  const fetchPage = useCallback(
    async (productId: string, variantId: string, after: string | null) => {
      const request = ++requestRef.current;
      setLoad({ phase: "loading" });
      let result: Awaited<ReturnType<typeof loadAdjustmentsAction>>;
      try {
        result = await loadAdjustmentsAction({
          productId,
          variantId,
          // also ask for the system rows ("Shipped" and "Returned — order #N"); an older API ignores these
          includeOrderShipments: true,
          includeOrderReturns: true,
          includeOrderRefunds: true,
          ...(after !== null ? { after } : {}),
        });
      } catch {
        if (request === requestRef.current) setLoad({ phase: "error", unauthorized: false });
        return;
      }
      if (request !== requestRef.current) return;
      if (result.outcome !== "ok") {
        setLoad({ phase: "error", unauthorized: result.outcome === "unauthorized" });
        return;
      }
      setItems((previous) => (after === null ? result.items : [...previous, ...result.items]));
      setCursor(result.pageInfo.endCursor);
      setHasMore(result.pageInfo.hasNextPage);
      setLoad({ phase: "ready" });
    },
    [],
  );

  const productId = active?.productId;
  const variantId = active?.variantId;
  useEffect(() => {
    requestRef.current += 1;
    setItems([]);
    setCursor(null);
    setHasMore(false);
    if (productId === undefined || variantId === undefined) {
      setLoad({ phase: "ready" });
      return;
    }
    void fetchPage(productId, variantId, null);
  }, [productId, variantId, fetchPage]);

  const row = rows.find(
    (candidate) => candidate.productId === productId && candidate.variantId === variantId,
  );

  return (
    <Dialog open={active !== null} onOpenChange={(open) => !open && closeDrawer()}>
      <DialogContent position="inline-start" className="w-[min(28rem,92vw)]">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>
            {row !== undefined ? (
              <>
                <bdi dir="auto">{row.productTitle}</bdi>
                {row.variantTitle !== null && (
                  <>
                    {" / "}
                    <bdi dir="auto">{row.variantTitle}</bdi>
                  </>
                )}
              </>
            ) : (
              copy.description
            )}
          </DialogDescription>
        </DialogHeader>

        {load.phase === "error" ? (
          <p role="alert" className="text-destructive text-sm">
            {load.unauthorized ? copy.unauthorized : copy.error}
          </p>
        ) : load.phase === "loading" && items.length === 0 ? (
          <p role="status" className="text-muted-foreground text-sm">
            {copy.loading}
          </p>
        ) : items.length === 0 ? (
          <p role="note" className="text-muted-foreground text-sm">
            {copy.empty}
          </p>
        ) : (
          <ol className="divide-border flex flex-col divide-y">
            {items.map((entry) => (
              <li key={entry.id} className="flex flex-col gap-0.5 py-3 text-sm">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="font-medium">
                    {namesOrder(entry.kind) ? (
                      <OrderRowLabel
                        entry={entry}
                        kind={entry.kind}
                        copy={copy}
                        onNavigate={closeDrawer}
                      />
                    ) : (
                      <>
                        {copy.kinds[entry.kind]} · {stock.reasons[entry.reason]}
                      </>
                    )}
                  </span>
                  <span
                    className="font-semibold tabular-nums"
                    dir="ltr"
                    data-delta={
                      entry.delta > 0 ? "positive" : entry.delta < 0 ? "negative" : "zero"
                    }
                  >
                    {formatDelta(locale, entry.delta)}
                  </span>
                </div>
                <span className="text-muted-foreground text-xs">
                  {copy.onHandAfter.replace("{onHand}", formatNumber(locale, entry.onHandAfter))}
                  {locations.get(entry.warehouseId) !== undefined && (
                    <>
                      {" · "}
                      <bdi dir="auto">{locations.get(entry.warehouseId)}</bdi>
                    </>
                  )}
                </span>
                <span className="text-muted-foreground text-xs">
                  {formatWhen(locale, entry.createdAt)} ·{" "}
                  <bdi dir="auto">
                    {entry.kind === "order_shipment"
                      ? copy.system
                      : (staffLabel(entry.actorLabel) ?? copy.staff)}
                  </bdi>
                </span>
                {entry.note !== null && (
                  <span className="text-xs">
                    <bdi dir="auto">{entry.note}</bdi>
                  </span>
                )}
              </li>
            ))}
          </ol>
        )}

        {hasMore && load.phase !== "error" && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={load.phase === "loading"}
            disabled={load.phase === "loading"}
            onClick={() => {
              if (productId !== undefined && variantId !== undefined && cursor !== null) {
                void fetchPage(productId, variantId, cursor);
              }
            }}
          >
            {copy.loadMore}
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}

"use client";

import { useId, useState, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";

/**
 * The thank-you page's order summary, in ONE place in the DOM. Below `lg` it sits under the header
 * as a collapsed bar ("Order summary" + the total, a button with `aria-expanded`) that opens the
 * summary; from `lg` up the bar is gone and the same element is the muted, sticky aside of the
 * two-column layout. Never two copies of the lines (one for each screen size): the summary is
 * `children`, rendered on the server, and this component only decides whether it shows.
 *
 * Closed by default: a shopper who has just paid wants the confirmation, not the receipt, first.
 */
export function OrderSummaryToggle({
  label,
  total,
  children,
}: {
  /** The bar's text and the aside's accessible name ("Order summary"). */
  readonly label: string;
  /** The order total, shown at the bar's end while it is collapsed. */
  readonly total: ReactNode;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <div className="flex flex-col gap-3 lg:order-last">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="bg-muted border-border flex w-full items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm lg:hidden"
      >
        <span className="flex items-center gap-1.5 font-medium">
          {label}
          <ChevronDownIcon aria-hidden="true" className={open ? "size-4 rotate-180" : "size-4"} />
        </span>
        <span className="text-base font-semibold">{total}</span>
      </button>
      <aside
        id={panelId}
        aria-label={label}
        className={`bg-muted border-border rounded-lg border p-4 lg:sticky lg:top-6 lg:self-start ${
          open ? "block" : "hidden lg:block"
        }`}
      >
        {children}
      </aside>
    </div>
  );
}

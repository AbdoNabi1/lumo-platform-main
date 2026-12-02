"use client";

import { HistoryIcon } from "lucide-react";
import { useOptionalStockDrafts } from "./stock-draft-context";

/**
 * Opens one variant's adjustment history. History is a read (`inventory:read`), so every role that can see
 * the table gets it — a viewer included. Rendered outside the draft provider (a bare table) it is absent.
 */
export function HistoryButton({
  productId,
  variantId,
  name,
}: {
  readonly productId: string;
  readonly variantId: string;
  readonly name: string;
}) {
  const drafts = useOptionalStockDrafts();
  if (drafts === null) return null;
  return (
    <button
      type="button"
      data-history-trigger="true"
      aria-label={drafts.copy.historyOpen.replace("{name}", name)}
      onClick={() => drafts.openDrawer(productId, variantId)}
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring ms-auto rounded-md p-1.5 focus-visible:outline-none focus-visible:ring-2"
    >
      <HistoryIcon aria-hidden="true" className="size-4" />
    </button>
  );
}

import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { StockDraftProvider } from "@/components/inventory/stock-draft-context";
import { readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";

/**
 * Mounts the pending-changes provider ABOVE the Inventory page, so unsaved stock changes survive a search,
 * a location change and a page change (the page re-renders; this layout does not). The session keys the
 * store: the next staff member to sign in on the same tab never sees the previous one's drafts.
 */
export default async function InventoryLayout({ children }: { readonly children: ReactNode }) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const session = await readSession();
  const sessionKey = `${session?.tenantId ?? "none"}:${session?.principalId ?? "anonymous"}`;
  return (
    <StockDraftProvider sessionKey={sessionKey} copy={dictionaryFor(locale).stockAdjust}>
      {children}
    </StockDraftProvider>
  );
}

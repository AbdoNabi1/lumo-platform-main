"use client";

import { useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Button } from "@platform/ui";
import { hasNoticeCookie, noticeCookieAssignment } from "@/lib/cookie-notice-model";
import type { Dictionary } from "@/messages/en";

const noSubscription = () => () => undefined;

/**
 * Tracking P2-D12: the cookie notice. It informs and nothing more: one OK button, no reject button (a
 * reject that changed nothing would be deceptive), no modal, no focus trap, and it gates no tracking.
 * The server decides whether to render it (the shop's switch and the `_mb_notice` cookie); the browser
 * re-checks the cookie after hydration (another tab may have pressed OK) and OK writes that cookie.
 *
 * It is a labelled region pinned to the bottom edge, in the page's reading order after the footer, so a
 * keyboard reaches it last and nothing is hidden behind it for long. Only logical (start/end) spacing is
 * used, so it is correct in both directions.
 */
export function CookieNotice({
  t,
  privacyHref,
}: {
  readonly t: Dictionary;
  /** The store's privacy policy page, or `null` when the store has none (then no link is shown). */
  readonly privacyHref: string | null;
}) {
  const [dismissed, setDismissed] = useState(false);
  const acknowledged = useSyncExternalStore(
    noSubscription,
    () => hasNoticeCookie(document.cookie),
    () => false,
  );
  if (dismissed || acknowledged) return null;

  const copy = t.cookieNotice;
  return (
    <div
      role="region"
      aria-label={copy.label}
      className="fixed inset-x-0 bottom-0 z-40 px-3 pb-3 sm:px-4 sm:pb-4"
    >
      <div className="bg-background text-foreground border-border mx-auto flex max-w-3xl flex-col gap-3 rounded-lg border p-4 text-sm shadow-lg sm:flex-row sm:items-center sm:justify-between">
        <p className="text-muted-foreground">
          {copy.message}
          {privacyHref === null ? null : (
            <>
              {" "}
              <Link href={privacyHref} className="text-foreground font-medium underline">
                {copy.privacyLink}
              </Link>
            </>
          )}
        </p>
        <Button
          type="button"
          size="md"
          className="shrink-0 self-end sm:self-auto"
          onClick={() => {
            document.cookie = noticeCookieAssignment(process.env.NODE_ENV === "production");
            setDismissed(true);
          }}
        >
          {copy.ok}
        </Button>
      </div>
    </div>
  );
}

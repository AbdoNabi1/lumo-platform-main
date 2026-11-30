"use client";

import { useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Button } from "@platform/ui";
import { hasNoticeCookie, noticeCookieAssignment } from "@/lib/cookie-notice-model";
import type { Dictionary } from "@/messages/en";

const noSubscription = () => () => undefined;

/**
 * Where keyboard focus goes when the notice that holds it disappears: the footer the notice follows in
 * reading order, else the main content. Neither is focusable by default, so it is made programmatically
 * focusable (`tabindex="-1"`, out of the tab order) only now, and a tabindex it already has is kept.
 */
function moveFocusToPage(): void {
  const target =
    document.querySelector<HTMLElement>("footer") ?? document.querySelector<HTMLElement>("main");
  if (target === null) return;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus();
}

/**
 * Tracking P2-D12: the cookie notice. It informs and nothing more: one OK button, no reject button (a
 * reject that changed nothing would be deceptive), no modal, no focus trap, and it gates no tracking.
 * The server decides whether to render it (the shop's switch and the `_mb_notice` cookie); the browser
 * re-checks the cookie after hydration (another tab may have pressed OK) and OK writes that cookie.
 *
 * It is a labelled region pinned to the bottom edge, in the page's reading order after the footer, so a
 * keyboard reaches it last and nothing is hidden behind it for long. Only logical (start/end) spacing is
 * used, so it is correct in both directions. When OK is pressed with keyboard focus inside the notice,
 * focus moves to the footer (else the main content) as the notice goes, so it never drops to the body;
 * nothing is focused on mount and nothing is trapped.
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
  const region = useRef<HTMLDivElement>(null);
  const acknowledged = useSyncExternalStore(
    noSubscription,
    () => hasNoticeCookie(document.cookie),
    () => false,
  );
  if (dismissed || acknowledged) return null;

  const copy = t.cookieNotice;
  return (
    <div
      ref={region}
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
            // Read before the notice unmounts: afterwards the focus is already on the body.
            const hadFocus = region.current?.contains(document.activeElement) === true;
            document.cookie = noticeCookieAssignment(process.env.NODE_ENV === "production");
            setDismissed(true);
            if (hadFocus) moveFocusToPage();
          }}
        >
          {copy.ok}
        </Button>
      </div>
    </div>
  );
}

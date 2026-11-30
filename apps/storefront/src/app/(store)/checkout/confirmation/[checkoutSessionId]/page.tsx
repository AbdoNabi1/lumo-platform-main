import type { Metadata } from "next";
import { cookies } from "next/headers";
import { ShoppingCartIcon } from "lucide-react";
import { ConfirmationMissingPanel, OrderConfirmation } from "@/components/order-confirmation";
import { StatePanel } from "@/components/state-panel";
import { GUEST_SESSION_COOKIE } from "@/lib/cart";
import { CUSTOMER_SESSION_COOKIE, resolveCurrentCustomer } from "@/lib/customer-session";
import { dictionaryFor } from "@/lib/i18n";
import { getPreviewToken, getRequestLocale } from "@/lib/request-locale";
import { getCheckoutSession } from "@/lib/runtime-api";

/** A thank-you page is the shopper's own receipt: never indexed, never leaked through `Referer`. */
export const metadata: Metadata = {
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** The runtime refuses anything but a UUID without a lookup; so does the page, without a network call. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The thank-you page. The checkout session id is in the URL; ownership is proved by the guest cookie
 * (`GUEST_SESSION_COOKIE`), which the runtime checks (`requireOwnedSession`): another shopper's id, an
 * unknown id and a session with no order all render the same "Nothing to confirm" panel, so the page
 * never reveals whether an id exists.
 *
 * This page only READS cookies and never writes one. It does not need the checkout cookie, so a
 * reload, Back/Forward and a bookmark all show the same order for as long as the browser keeps its
 * guest cookie (30 days). (The page used to clear the checkout cookie from a Server Action on mount;
 * a cookie write inside an action re-renders the current route without the cookie, which swapped the
 * confirmation for "Nothing to confirm" a moment after it appeared.)
 */
export default async function ThankYouPage({
  params,
}: {
  readonly params: Promise<{ readonly checkoutSessionId: string }>;
}) {
  const { checkoutSessionId } = await params;
  const jar = await cookies();
  const locale = await getRequestLocale();
  const t = dictionaryFor(locale);

  // Ruling 15: a preview is view-only; nothing about a checkout is read or shown.
  if ((await getPreviewToken()) !== null) {
    return (
      <main className="mx-auto flex max-w-2xl flex-col gap-6 p-8">
        <StatePanel
          icon={<ShoppingCartIcon className="size-6" />}
          title={t.preview.unavailable}
          body={t.preview.banner}
        />
      </main>
    );
  }

  const sessionRef = jar.get(GUEST_SESSION_COOKIE)?.value;
  const [session, customer] =
    sessionRef !== undefined && UUID.test(checkoutSessionId)
      ? await Promise.all([
          getCheckoutSession(checkoutSessionId, sessionRef),
          resolveCurrentCustomer(jar.get(CUSTOMER_SESSION_COOKIE)?.value),
        ])
      : [null, null];

  const body =
    session !== null && session.status >= 200 && session.status < 300 ? session.body : null;

  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-6 p-8">
      {body === null || body.orderRef === null ? (
        <ConfirmationMissingPanel t={t} />
      ) : (
        <OrderConfirmation
          session={body}
          t={t}
          locale={locale}
          signedIn={customer?.status === "signed-in"}
        />
      )}
    </main>
  );
}

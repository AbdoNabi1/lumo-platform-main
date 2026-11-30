import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { ShoppingCartIcon } from "lucide-react";
import { ConfirmationMissingPanel } from "@/components/order-confirmation";
import { StatePanel } from "@/components/state-panel";
import { CHECKOUT_SESSION_COOKIE, GUEST_SESSION_COOKIE } from "@/lib/cart";
import { dictionaryFor } from "@/lib/i18n";
import { getPreviewToken, getRequestLocale } from "@/lib/request-locale";
import { getCheckoutSession } from "@/lib/runtime-api";

/**
 * The old confirmation URL, kept for open tabs and old links. The thank-you page now lives at
 * `/checkout/confirmation/<checkoutSessionId>` (it survives a reload; this URL could not, because it
 * depended on the checkout cookie). When this browser's checkout cookie names a session that has an
 * order, go there; otherwise there is nothing to confirm. It only reads cookies and writes none.
 */
export default async function CheckoutConfirmationPage() {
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
  const checkoutSessionId = jar.get(CHECKOUT_SESSION_COOKIE)?.value;
  const session =
    sessionRef !== undefined && checkoutSessionId !== undefined
      ? await getCheckoutSession(checkoutSessionId, sessionRef)
      : null;
  if (
    checkoutSessionId !== undefined &&
    session !== null &&
    session.status >= 200 &&
    session.status < 300 &&
    (session.body?.orderRef ?? null) !== null
  ) {
    redirect(`/checkout/confirmation/${encodeURIComponent(checkoutSessionId)}`);
  }

  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-6 p-8">
      <ConfirmationMissingPanel t={t} />
    </main>
  );
}

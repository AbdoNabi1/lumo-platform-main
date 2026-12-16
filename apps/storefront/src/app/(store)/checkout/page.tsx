import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AlertTriangleIcon, ArrowLeftIcon, ShoppingCartIcon } from "lucide-react";
import { CartCountNotify } from "@/components/cart-count-notify";
import { CheckoutView } from "@/components/checkout-view";
import { LoginRequiredNotice } from "@/components/login-required-notice";
import { StatePanel } from "@/components/state-panel";
import { CHECKOUT_SESSION_COOKIE, GUEST_SESSION_COOKIE, INVOICE_CHECKOUT_COOKIE } from "@/lib/cart";
import { CART_WRITE_STAMP_COOKIE, parseCartWriteStamp } from "@/lib/cart-count";
import { loadCheckoutSettings } from "@/lib/checkout-settings";
import { CUSTOMER_SESSION_COOKIE, resolveCurrentCustomer } from "@/lib/customer-session";
import { dictionaryFor } from "@/lib/i18n";
import { getPreviewToken, getRequestLocale } from "@/lib/request-locale";
import { getCheckoutSession, getPaymentMethods, getShippableCountries } from "@/lib/runtime-api";

/**
 * Checkout page (Phase 2 — Public checkout). Resolves the caller's OWN active checkout session
 * from two HttpOnly cookies — `GUEST_SESSION_COOKIE` (the ownership proof) and
 * `CHECKOUT_SESSION_COOKIE` (which session, set by `startCheckout` in `app/(store)/checkout/actions.ts`) —
 * the same "a Server Component only ever READS a cookie" split `app/(store)/cart/page.tsx` uses. Missing
 * either cookie, or a 404/network failure resolving the session, all render the same recoverable
 * "back to cart" state (Task 5's rule: an ownership failure is not an error page) — this is exactly
 * what an expired or cleared checkout looks like, and a shopper should just start again from
 * `/cart`.
 *
 * Back from the thank-you page restores the `/checkout` payload rendered BEFORE the order. The page
 * echoes the cart write stamp it was rendered under to `CheckoutView` (`renderedStamp`, like
 * `/cart`): placing the order raised the stamp, so the old payload refreshes into the placed state
 * and is inert meanwhile. A placed cash-on-delivery order whose payment initiation succeeded
 * (`paymentInitiated === true`, the owned GET's flag) has nothing left to do here and goes to its
 * receipt; `false`/absent keeps the payment-only retry (the initiation may have failed), and so does
 * every hosted payment.
 *
 * Mutation controls (the stepper) live in `CheckoutView`, a Client Component calling the Server
 * Actions in `app/(store)/checkout/actions.ts` directly.
 */
export default async function CheckoutPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ readonly dropped?: string }>;
}) {
  const jar = await cookies();
  const locale = await getRequestLocale();
  const t = dictionaryFor(locale);
  // Ruling 15: a preview is view-only; nothing about a checkout is read or shown.
  if ((await getPreviewToken()) !== null)
    return (
      <main className="mx-auto flex max-w-2xl flex-col gap-6 p-8">
        <StatePanel
          icon={<ShoppingCartIcon className="size-6" />}
          title={t.preview.unavailable}
          body={t.preview.banner}
        />
      </main>
    );
  // Order operations Part 3: a recovery link's claim could not carry every line over.
  const { dropped } = await searchParams;

  const sessionRef = jar.get(GUEST_SESSION_COOKIE)?.value;
  const checkoutSessionId = jar.get(CHECKOUT_SESSION_COOKIE)?.value;

  // Every read below depends only on a cookie (or on nothing), so they run as ONE parallel round
  // instead of five serial runtime round trips. This page is rendered again after most checkout
  // actions, so the saving repeats. A rejected read fails the page exactly as it did in sequence.
  const [session, customer, paymentMethods, shippableCountries, settings] = await Promise.all([
    sessionRef !== undefined && checkoutSessionId !== undefined
      ? getCheckoutSession(checkoutSessionId, sessionRef)
      : Promise.resolve(null),
    // A signed-in customer's contact email is pre-filled and applied without re-entry. Resolved
    // server-side from their opaque session cookie (a real round trip) — "error"/"signed-out" both
    // simply mean "ask for an email", never a reason to block checkout.
    resolveCurrentCustomer(jar.get(CUSTOMER_SESSION_COOKIE)?.value),
    // What this merchant offers, in API order (no priority). Read on every render so a merchant who
    // disables a method is reflected immediately; `null` (unreachable) fails closed at the payment step.
    getPaymentMethods(),
    // The countries the shop's shipping zones cover (Plan 3C); `null` (unreachable) fails closed in the form.
    getShippableCountries(),
    // Wave 2a: the shop's checkout switches, read fresh on every render (never the 60 s shell cache) and
    // falling back to the defaults, which are today's form, when the read fails (see `loadCheckoutSettings`).
    loadCheckoutSettings(),
  ]);
  const found =
    session !== null && session.status >= 200 && session.status < 300 && session.body !== null;
  if (
    found &&
    checkoutSessionId !== undefined &&
    session.body.orderRef !== null &&
    session.body.selectedPaymentMethod === "cod" &&
    session.body.paymentInitiated === true
  ) {
    redirect(`/checkout/confirmation/${checkoutSessionId}`);
  }
  const renderedStamp = parseCartWriteStamp(jar.get(CART_WRITE_STAMP_COOKIE)?.value);
  // Part 4 (task 10 review M4): this browser's checkout came from an invoice link, so a lost one was
  // most likely opened by someone else since (the last opener owns it); the cart is not involved.
  const lostInvoice =
    !found &&
    checkoutSessionId !== undefined &&
    jar.get(INVOICE_CHECKOUT_COOKIE)?.value === checkoutSessionId;

  const accountEmail = customer.status === "signed-in" ? customer.customer.email : null;
  // Require login: a guest is told so up front. "error" (the account service could not be reached)
  // is not "signed out": the form shows and the server, which enforces the rule itself, decides.
  const mustSignIn = settings.requireLogin && customer.status === "signed-out";

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-6 p-8">
      {/* A recovery claim refilled the cart and wrote the count before redirecting here; the header
          re-reads it now. Not a cart read: the page itself never fetches the cart. */}
      <CartCountNotify />
      {/* Part 4: an invoice checkout is the merchant's draft order — the shopper's cart is not involved. */}
      {session?.body?.draftInvoice == null && !lostInvoice && (
        <Link
          href="/cart"
          className="text-muted-foreground inline-flex items-center gap-1.5 text-sm"
        >
          <ArrowLeftIcon aria-hidden="true" className="size-4 rtl:rotate-180" />
          {t.checkout.backToCart}
        </Link>
      )}

      {dropped === "1" && (
        <p
          role="status"
          className="bg-warning-subtle text-warning-foreground rounded-2xl px-4 py-3 text-sm"
        >
          {t.checkout.itemsDropped}
        </p>
      )}

      {mustSignIn ? (
        <LoginRequiredNotice t={t} showRegister={settings.accountsMode !== "disabled"} />
      ) : lostInvoice ? (
        <StatePanel
          icon={<AlertTriangleIcon className="size-6" />}
          title={t.checkout.invoiceOwnershipErrorTitle}
          body={t.checkout.invoiceOwnershipErrorBody}
          action={{ href: "/", label: t.recovery.backToShop }}
        />
      ) : !found ? (
        <StatePanel
          icon={<AlertTriangleIcon className="size-6" />}
          title={t.checkout.ownershipErrorTitle}
          body={t.checkout.ownershipErrorBody}
          action={{ href: "/cart", label: t.checkout.backToCart }}
        />
      ) : (
        <CheckoutView
          session={session.body}
          t={t}
          locale={locale}
          accountEmail={accountEmail}
          paymentMethods={paymentMethods}
          shippableCountries={shippableCountries}
          settings={settings}
          renderedStamp={renderedStamp}
        />
      )}
    </main>
  );
}

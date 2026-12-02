import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { COUNTRY_CODES } from "@platform/regions";
import { clearAttemptKey } from "@/lib/checkout-attempt-key";
import type { ShippableCountries } from "@/lib/checkout-address";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";
import { en } from "@/messages/en";
import type {
  CheckoutActionResult,
  CompleteCheckoutResult,
  RecalculateActionResult,
} from "@/app/(store)/checkout/actions";
import { CheckoutView } from "./checkout-view";

/**
 * Sol's finding 3. The tax step no longer re-renders /checkout, but it does commit new discounts, tax and
 * totals on the server, and the summary shows them. When the FINAL recalculation then fails, "Complete
 * order" stops: nothing else would have refreshed the page, so the shopper would keep looking at the
 * expired discount and the old total. The page is refreshed on that failure; the happy path (where
 * `recalculate` revalidates the page itself) must not refresh a second time.
 */
const requestTax = vi.fn<(id: string) => Promise<CheckoutActionResult>>();
const recalculate = vi.fn<(id: string) => Promise<RecalculateActionResult>>();
const completeCheckout = vi.fn<(id: string, key: string) => Promise<CompleteCheckoutResult>>();
const fixtures = vi.hoisted(() => {
  const id = "00000000-0000-4000-8000-000000000001";
  return { id, ok: { ok: true as const, checkoutSessionId: id } };
});
const OK: CheckoutActionResult = fixtures.ok;

vi.mock("@/app/(store)/checkout/actions", () => ({
  setContactEmail: async () => fixtures.ok,
  setShippingAddress: async () => fixtures.ok,
  requestShippingQuote: async () => ({
    ok: true,
    checkoutSessionId: fixtures.id,
    quotes: [{ method: "rate-standard", name: "Standard shipping", rateAmountMinor: 500 }],
  }),
  selectShipping: async () => fixtures.ok,
  setBillingAddress: async () => fixtures.ok,
  selectPayment: async () => fixtures.ok,
  recalculate: (id: string) => recalculate(id),
  requestTax: (id: string) => requestTax(id),
  completeCheckout: (id: string, key: string) => completeCheckout(id, key),
  checkCompletion: async () => ({ ok: true, completed: false }),
  initiatePayment: async () => ({ ok: true, next: "confirmation" }),
  applyDiscountCode: async () => fixtures.ok,
  removeDiscountCode: async () => fixtures.ok,
}));

const push = vi.fn();
const refresh = vi.fn<() => void>();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));

const SHIPS_TO: ShippableCountries = { countries: [...COUNTRY_CODES], restOfWorld: false };

/** What the shopper saw: SAVE10 applied, EGP 216.00 to pay. */
function seen(): CheckoutSessionSummary {
  return {
    id: fixtures.id,
    status: "started",
    currency: "EGP",
    items: [
      {
        productId: "00000000-0000-4000-8000-000000000002",
        title: "Linen Shirt",
        variantTitle: "L",
        quantity: 2,
        unitPriceAmountMinor: 12000,
      },
    ],
    totals: {
      subtotalMinor: 24000,
      shippingMinor: 500,
      taxMinor: 0,
      grandTotalMinor: 21600,
      discountMinor: 2900,
      shippingDiscountMinor: 0,
    },
    discount: {
      codes: [{ code: "SAVE10", applicable: true, reason: null }],
      applied: [{ title: "Ten off", code: "SAVE10", discountClass: "order", amountMinor: 2900 }],
    },
    shippingAddress: null,
    billingAddress: null,
    contactEmail: null,
    selectedShippingMethod: "rate-standard",
    selectedPaymentMethod: null,
    orderRef: null,
  };
}

/** What the tax step committed: SAVE10 had expired, so the discount is gone and the total is EGP 245.00. */
function committed(): CheckoutSessionSummary {
  return {
    ...seen(),
    totals: {
      subtotalMinor: 24000,
      shippingMinor: 500,
      taxMinor: 0,
      grandTotalMinor: 24500,
      discountMinor: 0,
      shippingDiscountMinor: 0,
    },
    discount: { codes: [{ code: "SAVE10", applicable: false, reason: "expired" }], applied: [] },
  };
}

/** The page: Next re-renders the Server Component and hands the client view new props on refresh. */
function Page() {
  const [session, setSession] = useState(seen());
  refresh.mockImplementation(() => {
    act(() => setSession(committed()));
  });
  return (
    <CheckoutView
      session={session}
      t={en}
      locale="en"
      accountEmail={null}
      paymentMethods={["cod", "stripe"]}
      shippableCountries={SHIPS_TO}
    />
  );
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const submit = () => screen.getByRole("button", { name: /Complete order|Pay now/ });
const summary = () => within(screen.getByRole("complementary"));

function fillEverything(): void {
  const values: Array<[string, string]> = [
    [en.checkout.contact.label, "guest@example.com"],
    [en.checkout.address.name, "Mona Ali"],
    [en.checkout.address.line1, "1 Main St"],
    [en.checkout.address.city, "Cairo"],
    [en.checkout.address.phone, "01012345678"],
    [en.checkout.address.governorate, "EG-C"],
  ];
  for (const [label, value] of values) fireEvent.change(field(label), { target: { value } });
}

beforeEach(() => {
  expect.hasAssertions();
  vi.clearAllMocks();
  clearAttemptKey("complete", fixtures.id);
  clearAttemptKey("payment", fixtures.id);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  requestTax.mockResolvedValue(OK);
  completeCheckout.mockResolvedValue({ ok: true } as CompleteCheckoutResult);
});

describe("Complete order: the final recalculation fails after the tax step committed", () => {
  it("refreshes the checkout, so the summary shows the committed totals instead of the stale ones", async () => {
    recalculate.mockResolvedValue({ ok: false, reason: "network" });
    render(<Page />);
    expect(summary().getByText(/216\.00/)).toBeInTheDocument();
    fillEverything();

    fireEvent.click(submit());

    // The shopper is told, nothing was placed ...
    expect(await screen.findByRole("alert", {}, { timeout: 5000 })).toHaveTextContent(
      en.checkout.networkErrorBody,
    );
    expect(completeCheckout).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    // ... and the summary now shows what the tax step committed, not what was on screen before.
    expect(refresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(summary().getByText(/245\.00/)).toBeInTheDocument());
    expect(summary().queryByText(/216\.00/)).toBeNull();
    expect(summary().queryByText("Ten off")).toBeNull();
  });

  it("does not refresh when the tax step itself fails (nothing was committed)", async () => {
    requestTax.mockResolvedValue({ ok: false, reason: "network" });
    render(<Page />);
    fillEverything();

    fireEvent.click(submit());

    expect(await screen.findByRole("alert", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(recalculate).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not refresh a second time on the happy path: recalculate revalidates it already", async () => {
    recalculate.mockResolvedValue({
      ok: true,
      checkoutSessionId: fixtures.id,
      discounts: { order: 2900, shipping: 0 },
    });
    render(<Page />);
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(refresh).not.toHaveBeenCalled();
  });
});

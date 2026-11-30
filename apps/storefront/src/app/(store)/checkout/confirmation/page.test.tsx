import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { ar } from "@/messages/ar";

/**
 * The old `/checkout/confirmation` URL is a thin shim now: with a checkout cookie that names a
 * session with an order it redirects to the thank-you page for that id, otherwise it says there is
 * nothing to confirm. It reads cookies and writes none (the jar has no set/delete on purpose).
 */
const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    }),
}));

const redirect = vi.hoisted(() =>
  vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  }),
);
vi.mock("next/navigation", () => ({ redirect }));

const request = vi.hoisted(() => ({ token: null as string | null }));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => (jar.get("morbeh-storefront-locale") === "ar" ? "ar" : "en"),
  getPreviewToken: async () => request.token,
}));
vi.mock("@/app/(store)/checkout/actions", () => {
  throw new Error("the confirmation shim must not import the checkout Server Actions");
});

const getCheckoutSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/runtime-api", () => ({ getCheckoutSession }));

const { default: CheckoutConfirmationPage } = await import("./page");

beforeEach(() => {
  request.token = null;
  jar.clear();
  jar.set("morbeh-storefront-guest-session", "guest-1");
  jar.set("morbeh_checkout_session", "3f2b8c1e-6a4d-4e1b-9c7a-2d5e8f0a1b34");
  getCheckoutSession.mockReset();
  redirect.mockClear();
});

describe("/checkout/confirmation (the old URL)", () => {
  it("redirects to the thank-you page of the session the checkout cookie names, once it has an order", async () => {
    expect.hasAssertions();
    getCheckoutSession.mockResolvedValue({ status: 200, body: { orderRef: "order-1" } });

    await expect(CheckoutConfirmationPage()).rejects.toThrow(
      "NEXT_REDIRECT /checkout/confirmation/3f2b8c1e-6a4d-4e1b-9c7a-2d5e8f0a1b34",
    );
    expect(getCheckoutSession).toHaveBeenCalledWith(
      "3f2b8c1e-6a4d-4e1b-9c7a-2d5e8f0a1b34",
      "guest-1",
    );
  });

  it("says there is nothing to confirm when the session has no order", async () => {
    expect.hasAssertions();
    getCheckoutSession.mockResolvedValue({ status: 200, body: { orderRef: null } });

    render(await CheckoutConfirmationPage());

    expect(screen.getByText(en.checkout.confirmation.missingTitle)).toBeInTheDocument();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("says there is nothing to confirm when the runtime does not know the session (404)", async () => {
    expect.hasAssertions();
    getCheckoutSession.mockResolvedValue({ status: 404, body: null });

    render(await CheckoutConfirmationPage());

    expect(screen.getByText(en.checkout.confirmation.missingTitle)).toBeInTheDocument();
    expect(redirect).not.toHaveBeenCalled();
  });

  it("with no checkout cookie it asks nothing and shows the panel, with a way back to the shop", async () => {
    expect.hasAssertions();
    jar.delete("morbeh_checkout_session");

    render(await CheckoutConfirmationPage());

    expect(getCheckoutSession).not.toHaveBeenCalled();
    expect(screen.getByText(en.checkout.confirmation.missingTitle)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: en.checkout.confirmation.backToShop })).toHaveAttribute(
      "href",
      "/",
    );
  });

  it("speaks Arabic in the panel", async () => {
    expect.hasAssertions();
    jar.set("morbeh-storefront-locale", "ar");
    jar.delete("morbeh_checkout_session");

    render(await CheckoutConfirmationPage());

    expect(screen.getByText(ar.checkout.confirmation.missingTitle)).toBeInTheDocument();
  });

  it("preview: 'Not available in preview', nothing is read and nothing redirects", async () => {
    expect.hasAssertions();
    request.token = "tok";

    render(await CheckoutConfirmationPage());

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(en.preview.unavailable);
    expect(getCheckoutSession).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });
});

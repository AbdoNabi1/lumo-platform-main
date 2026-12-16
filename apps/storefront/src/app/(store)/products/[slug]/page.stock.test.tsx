import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ProductSummary } from "@/lib/runtime-api";

const product: ProductSummary = {
  id: "p",
  sku: "S",
  name: "Shirt",
  slug: "shirt",
  status: "published",
  description: null,
  productType: null,
  tags: [],
  options: [],
  variants: [
    {
      id: "v",
      sku: "S",
      priceAmountMinor: 100,
      currency: "USD",
      selection: null,
      title: null,
      compareAtAmountMinor: null,
      sellableWhenOutOfStock: false,
    },
  ],
};
let resolvedProduct = product;
let available = 12;
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/request-locale", () => ({ getRequestLocale: async () => "en" }));
vi.mock("@/lib/customer-session", () => ({
  CUSTOMER_SESSION_COOKIE: "customer",
  resolveCurrentCustomer: async () => ({ status: "error" }),
}));
vi.mock("@/lib/runtime-api", () => ({ getProductReviews: async () => null }));
vi.mock("@/lib/catalog", () => ({
  resolveProductBySlug: async () => ({ status: "ok", product: resolvedProduct }),
  priceOf: () => ({ status: "ok", amountMinor: 100, currency: "USD" }),
  AvailabilityBook: {
    load: async () => ({
      resolve: () => ({ status: "ok", available }),
      resolveProduct: () => ({ status: "ok", available: 25 }),
    }),
  },
}));
vi.mock("@/components/product-gallery", () => ({ ProductGallery: () => null }));
vi.mock("@/components/product-reviews", () => ({ ProductReviews: () => null }));
vi.mock("@/components/write-review-form", () => ({ WriteReviewForm: () => null }));
vi.mock("@/components/add-to-wishlist-button", () => ({ AddToWishlistButton: () => null }));
vi.mock("@/app/(store)/cart/actions", () => ({ addToCart: vi.fn() }));

import ProductDetailPage from "./page";

describe("product detail stock", () => {
  it("does not treat a missing policy as a known limited variant", async () => {
    available = 0;
    const variant = product.variants[0]!;
    const { sellableWhenOutOfStock: _policy, ...withoutPolicy } = variant;
    resolvedProduct = { ...product, variants: [withoutPolicy as typeof variant] };
    render(
      await ProductDetailPage({
        params: Promise.resolve({ slug: "shirt" }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(screen.getByRole("button", { name: "Add to cart" })).toBeEnabled();
    expect(screen.queryByText("Sold out")).not.toBeInTheDocument();
  });

  it("does not render aggregate stock above the real variant controls", async () => {
    resolvedProduct = product;
    available = 12;
    render(
      await ProductDetailPage({
        params: Promise.resolve({ slug: "shirt" }),
        searchParams: Promise.resolve({}),
      }),
    );
    expect(screen.getByRole("button", { name: "Add to cart" })).toBeEnabled();
    expect(screen.queryByText(/25 in stock/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/12 in stock/i)).not.toBeInTheDocument();
  });
});

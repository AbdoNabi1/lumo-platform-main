import { beforeEach, describe, expect, it } from "vitest";
import {
  hasProductFilters,
  productsQueryFrom,
  productsSortOf,
  productsStatusOf,
  productsSuspenseKey,
  productsTabHref,
  productsTabOf,
  withProductParams,
} from "./products-list-params";

beforeEach(() => {
  expect.hasAssertions();
});

describe("productsQueryFrom", () => {
  it("status/vendor/type/tag/sort → API status/brandId/productType/tag/sort, default sort explicit", () => {
    expect(productsQueryFrom({})).toEqual({ first: 20, sort: "created_desc" });
    expect(
      productsQueryFrom({
        q: " tee ",
        status: "published",
        vendor: "b1",
        type: " Shirts ",
        tag: "summer",
        sort: "created_asc",
        after: "p9",
        stack: "p1",
      }),
    ).toEqual({
      first: 20,
      sort: "created_asc",
      after: "p9",
      query: "tee",
      status: "published",
      brandId: "b1",
      productType: "Shirts",
      tag: "summer",
    });
  });

  it("ignores an unknown status or sort, and blank values", () => {
    expect(productsQueryFrom({ status: "deleted", sort: "price", q: "  ", tag: "" })).toEqual({
      first: 20,
      sort: "created_desc",
    });
    expect(productsStatusOf({ status: "archived" })).toBe("archived");
    expect(productsStatusOf({ status: "ARCHIVED" })).toBeUndefined();
    expect(productsSortOf({ sort: ["created_asc", "created_desc"] })).toBe("created_asc");
  });

  it("the All tab sends no status, so archived stays in the list", () => {
    expect(productsQueryFrom({ q: "x" })).not.toHaveProperty("status");
    expect(productsTabOf(undefined)).toBe("all");
  });
});

describe("tabs", () => {
  it("maps statuses to the four tabs; unlisted and scheduled have none", () => {
    expect(productsTabOf("published")).toBe("active");
    expect(productsTabOf("draft")).toBe("draft");
    expect(productsTabOf("archived")).toBe("archived");
    expect(productsTabOf("unlisted")).toBeNull();
    expect(productsTabOf("scheduled")).toBeNull();
  });

  it("tab hrefs keep q, vendor, type, tag and sort and drop after, stack and the old status", () => {
    const params = {
      q: "tee",
      vendor: "b1",
      type: "Shirts",
      tag: "summer",
      sort: "created_asc",
      status: "draft",
      after: "p9",
      stack: "p1,p5",
    };
    expect(productsTabHref("all", params)).toBe(
      "/products?q=tee&vendor=b1&type=Shirts&tag=summer&sort=created_asc",
    );
    expect(productsTabHref("active", params)).toBe(
      "/products?status=published&q=tee&vendor=b1&type=Shirts&tag=summer&sort=created_asc",
    );
    expect(productsTabHref("archived", {})).toBe("/products?status=archived");
    expect(productsTabHref("all", {})).toBe("/products");
  });
});

describe("filters in the URL", () => {
  it("withProductParams sets, removes and keeps unrelated params, and drops after/stack", () => {
    expect(
      withProductParams("q=tee&sort=created_asc&after=p9&stack=p1", { vendor: "b1", q: "" }),
    ).toBe("sort=created_asc&vendor=b1");
  });

  it("hasProductFilters ignores sort and paging", () => {
    expect(hasProductFilters({ sort: "created_asc", after: "p9" })).toBe(false);
    expect(hasProductFilters({ status: "draft" })).toBe(true);
    expect(hasProductFilters({ tag: "x" })).toBe(true);
    expect(hasProductFilters({ status: "bogus" })).toBe(false);
  });

  it("the Suspense key changes with every filter, the sort, the cursor and the trail", () => {
    const base = productsSuspenseKey({});
    const variants = [
      { q: "a" },
      { status: "draft" },
      { vendor: "b1" },
      { type: "t" },
      { tag: "g" },
      { sort: "created_asc" },
      { after: "p2" },
      { stack: "p1" },
    ];
    const keys = variants.map((params) => productsSuspenseKey(params));
    expect(new Set([base, ...keys]).size).toBe(variants.length + 1);
  });
});

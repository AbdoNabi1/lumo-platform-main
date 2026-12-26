import { describe, expect, it } from "vitest";
import {
  NO_ORDER_ACTIONS,
  NO_RETURN_ACTIONS,
  returnActionPermissionsFor,
  ORDER_VIEWS,
  orderActionPermissionsFor,
  ordersExportContextFor,
  ordersViewHref,
  parseOrderIds,
  parseOrderView,
} from "./order-views";

describe("parseOrderView", () => {
  it("reads a known view, maps Home's legacy fulfillment link, and defaults to all", () => {
    expect(parseOrderView({ view: "unpaid" })).toBe("unpaid");
    expect(parseOrderView({ fulfillment: "unfulfilled" })).toBe("unfulfilled");
    expect(parseOrderView({ view: "archived", fulfillment: "unfulfilled" })).toBe("archived");
    expect(parseOrderView({ view: "bogus" })).toBe("all");
    expect(parseOrderView({})).toBe("all");
  });

  it("lists Shopify's tabs in Shopify's order", () => {
    expect(ORDER_VIEWS).toEqual(["all", "unfulfilled", "unpaid", "open", "archived"]);
  });
});

describe("ordersViewHref", () => {
  it("keeps the search and status, drops the cursor, and leaves All without a view param", () => {
    expect(ordersViewHref("all", {})).toBe("/orders");
    expect(ordersViewHref("unpaid", { q: "mona", status: "placed" })).toBe(
      "/orders?view=unpaid&q=mona&status=placed",
    );
    expect(ordersViewHref("all", { q: "mona" })).toBe("/orders?q=mona");
  });
});

describe("parseOrderIds", () => {
  it("splits, trims and dedupes a comma list", () => {
    expect(parseOrderIds(" a, b ,a,,", 50)).toEqual(["a", "b"]);
  });

  it("refuses nothing or more than the cap", () => {
    expect(parseOrderIds(undefined, 50)).toBeNull();
    expect(parseOrderIds(" , ", 50)).toBeNull();
    expect(parseOrderIds(Array.from({ length: 51 }, (_, i) => `o-${i}`).join(","), 50)).toBeNull();
  });
});

describe("ordersExportContextFor", () => {
  const params = { q: "mona", status: "placed", after: "cur-1" };

  it("builds the export context for operators and admins, carrying what the list shows", () => {
    for (const role of ["operator", "admin"]) {
      expect(ordersExportContextFor(role, "unpaid", params)).toEqual({
        view: "unpaid",
        q: "mona",
        status: "placed",
        after: "cur-1",
        hasFilters: true,
      });
    }
    expect(ordersExportContextFor("admin", "all", {})).toEqual({ view: "all", hasFilters: false });
  });

  it("gives viewers (no orders:export) and unknown roles no export at all", () => {
    expect(ordersExportContextFor("viewer", "all", {})).toBeUndefined();
    expect(ordersExportContextFor(undefined, "all", {})).toBeUndefined();
  });
});

describe("orderActionPermissionsFor (the role table, decided on the server)", () => {
  it("lets operators archive, fulfill and capture, and only admins mark cash as received", () => {
    expect(orderActionPermissionsFor("operator")).toEqual({
      canArchive: true,
      canFulfill: true,
      canShip: true,
      canCapture: true,
      canMarkCashReceived: false,
      canCancel: true,
      canRefund: true,
      canEdit: true,
      canSettleRefund: false,
      canEditNote: true,
      canTag: true,
      canComment: true,
    });
    expect(orderActionPermissionsFor("admin")).toEqual({
      canArchive: true,
      canFulfill: true,
      canShip: true,
      canCapture: true,
      canMarkCashReceived: true,
      canCancel: true,
      canRefund: true,
      canEdit: true,
      canSettleRefund: true,
      canEditNote: true,
      canTag: true,
      canComment: true,
    });
  });

  it("gives viewers and unknown roles none of the actions the API would refuse", () => {
    expect(orderActionPermissionsFor("viewer")).toEqual(NO_ORDER_ACTIONS);
    expect(orderActionPermissionsFor(undefined)).toEqual(NO_ORDER_ACTIONS);
    expect(Object.values(NO_ORDER_ACTIONS).every((allowed) => !allowed)).toBe(true);
  });
});

describe("the tag filter in links and the export context (Part 2)", () => {
  it("tab links keep the tag filter as one comma list", () => {
    expect(ordersViewHref("open", { tags: ["vip", "urgent"] })).toBe(
      "/orders?view=open&tag=vip%2Curgent",
    );
    expect(ordersViewHref("all", { tags: [] })).toBe("/orders");
  });

  it("the export context carries the tags and counts them as a filter", () => {
    expect(ordersExportContextFor("operator", "all", { tags: ["vip"] })).toEqual({
      view: "all",
      tags: ["vip"],
      hasFilters: true,
    });
  });
});

describe("the payment filter in links and the export context (wave 3b-1a)", () => {
  it("every tab link carries the payment filter, after the other filters", () => {
    expect.hasAssertions();
    expect(ordersViewHref("open", { paymentStatus: "partially_refunded" })).toBe(
      "/orders?view=open&paymentStatus=partially_refunded",
    );
    expect(ordersViewHref("all", { q: "mona", paymentStatus: "partially_refunded" })).toBe(
      "/orders?q=mona&paymentStatus=partially_refunded",
    );
    expect(ordersViewHref("all", { paymentStatus: undefined })).toBe("/orders");
  });

  it("the export context carries an applied filter and counts it as a filter", () => {
    expect.hasAssertions();
    expect(
      ordersExportContextFor("operator", "all", { paymentStatus: "partially_refunded" }),
    ).toEqual({ view: "all", paymentStatus: "partially_refunded", hasFilters: true });
    expect(ordersExportContextFor("admin", "all", { paymentStatus: undefined })).toEqual({
      view: "all",
      hasFilters: false,
    });
  });
});

describe("returnActionPermissionsFor (parallel to the order actions, C-B11)", () => {
  const all = {
    canCreate: true,
    canDecide: true,
    canIssueRma: true,
    canReceive: true,
    canInspect: true,
    canAccept: true,
    canClose: true,
    canResolve: true,
    canRefund: true,
  };

  it("lets an admin do everything", () => {
    expect(returnActionPermissionsFor("admin")).toEqual(all);
  });

  it("lets an operator do everything but refund money", () => {
    expect(returnActionPermissionsFor("operator")).toEqual({ ...all, canRefund: false });
  });

  it.each(["viewer", "stranger", undefined])("gives %s nothing", (role) => {
    expect(returnActionPermissionsFor(role)).toEqual(NO_RETURN_ACTIONS);
    expect(Object.values(NO_RETURN_ACTIONS).some(Boolean)).toBe(false);
  });
});

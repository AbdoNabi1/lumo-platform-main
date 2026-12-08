import { beforeEach, describe, expect, it } from "vitest";
import { isoAt, merchantHarness, merchantId } from "../testing/merchant-fixtures";
import { GetPlatformOverview } from "./merchant-overview.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

describe("GetPlatformOverview", () => {
  it("is all zero with no merchants (U10)", async () => {
    const h = merchantHarness();
    const result = await new GetPlatformOverview({
      tenants: h.tenants,
      staffDirectory: h.staffDirectory,
    }).execute();
    expect(result.ok && result.value).toEqual({
      total: 0,
      byStatus: { active: 0, suspended: 0, cancelled: 0 },
      newest: [],
    });
  });

  it("counts by status and lists the newest five with owner emails, newest first", async () => {
    const h = merchantHarness();
    const statuses = ["active", "suspended", "active", "cancelled", "active", "active", "active"];
    for (const [index, status] of statuses.entries()) {
      const n = index + 1;
      await h.addMerchant({
        n,
        name: `Shop ${n}`,
        status: status as "active" | "suspended" | "cancelled",
        createdAt: isoAt(n),
      });
      await h.addStaff({ email: `owner${n}@shop.test`, shopN: n, createdAt: isoAt(n) });
    }
    const result = await new GetPlatformOverview({
      tenants: h.tenants,
      staffDirectory: h.staffDirectory,
    }).execute();
    if (!result.ok) throw new Error("unexpected error");
    expect(result.value.total).toBe(7);
    expect(result.value.byStatus).toEqual({ active: 5, suspended: 1, cancelled: 1 });
    expect(result.value.newest.map((row) => row.id)).toEqual([
      merchantId(7),
      merchantId(6),
      merchantId(5),
      merchantId(4),
      merchantId(3),
    ]);
    expect(result.value.newest[0]).toEqual({
      id: merchantId(7),
      slug: "shop-7",
      name: "Shop 7",
      status: "active",
      createdAt: "2026-01-07T00:00:00.000Z",
      ownerEmail: "owner7@shop.test",
    });
  });
});

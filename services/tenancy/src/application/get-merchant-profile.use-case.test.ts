import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LETTERED_MERCHANT_ID,
  isoAt,
  merchantHarness,
  merchantId,
} from "../testing/merchant-fixtures";
import { GetMerchantProfile } from "./get-merchant-profile.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

async function profileUseCase() {
  const h = merchantHarness();
  await h.addMerchant({ n: 1, name: "Alpha Store", slug: "alpha-store", createdAt: isoAt(1) });
  await h.addStaff({ email: "owner@alpha.test", shopN: 1, createdAt: isoAt(1) });
  await h.addStaff({ email: "mate@alpha.test", shopN: 1, createdAt: isoAt(2) });
  return {
    h,
    useCase: new GetMerchantProfile({ tenants: h.tenants, staffDirectory: h.staffDirectory }),
  };
}

describe("GetMerchantProfile", () => {
  it("returns the row with createdAt ISO and the account-holder email (U11)", async () => {
    const { useCase } = await profileUseCase();
    const result = await useCase.execute({ merchantId: merchantId(1) });
    expect(result.ok && result.value).toEqual({
      id: merchantId(1),
      slug: "alpha-store",
      name: "Alpha Store",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      ownerEmail: "owner@alpha.test",
    });
  });

  it("answers NOT_FOUND for a non-uuid id without touching the repositories (U11)", async () => {
    const { h, useCase } = await profileUseCase();
    const findRecord = vi.spyOn(h.tenants, "findRecord");
    const owners = vi.spyOn(h.staffDirectory, "ownerEmailsOf");
    for (const id of ["tenant-local", "platform", "", "../etc"]) {
      const result = await useCase.execute({ merchantId: id });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("NOT_FOUND");
    }
    expect(findRecord).not.toHaveBeenCalled();
    expect(owners).not.toHaveBeenCalled();
  });

  it("answers NOT_FOUND for an unknown uuid (U11)", async () => {
    const { useCase } = await profileUseCase();
    const result = await useCase.execute({ merchantId: merchantId(9) });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("NOT_FOUND");
  });

  it("accepts an upper-case uuid, looks it up lower-case and reads the owner by the stored id", async () => {
    const h = merchantHarness();
    await h.addMerchant({
      n: 10,
      id: LETTERED_MERCHANT_ID,
      name: "Lettered Store",
      slug: "lettered-store",
      createdAt: isoAt(1),
    });
    await h.addStaff({
      email: "owner@lettered.test",
      shopId: LETTERED_MERCHANT_ID,
      createdAt: isoAt(1),
    });
    const useCase = new GetMerchantProfile({
      tenants: h.tenants,
      staffDirectory: h.staffDirectory,
    });
    const requested = LETTERED_MERCHANT_ID.toUpperCase();
    // The fixture really differs by case, so a missing lower-casing cannot hide.
    expect(requested).not.toBe(LETTERED_MERCHANT_ID);
    const findRecord = vi.spyOn(h.tenants, "findRecord");
    const owners = vi.spyOn(h.staffDirectory, "ownerEmailsOf");

    const result = await useCase.execute({ merchantId: requested });

    if (!result.ok) throw new Error(`unexpected error: ${result.error.message}`);
    expect(result.value.id).toBe(LETTERED_MERCHANT_ID);
    expect(result.value.ownerEmail).toBe("owner@lettered.test");
    expect(findRecord).toHaveBeenCalledTimes(1);
    expect(findRecord).toHaveBeenCalledWith(LETTERED_MERCHANT_ID);
    expect(owners).toHaveBeenCalledTimes(1);
    expect(owners).toHaveBeenCalledWith([result.value.id]);
  });

  it("reports a null owner email when the shop has no staff row", async () => {
    const h = merchantHarness();
    await h.addMerchant({ n: 2, name: "Lonely", createdAt: isoAt(2) });
    const useCase = new GetMerchantProfile({
      tenants: h.tenants,
      staffDirectory: h.staffDirectory,
    });
    const result = await useCase.execute({ merchantId: merchantId(2) });
    expect(result.ok && result.value.ownerEmail).toBeNull();
  });
});

import { expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { Principal } from "@platform/contracts";
import { wireAdmin } from "./composition";

it("exposes both guarded refund read ports through the real admin graph", async () => {
  expect.hasAssertions();
  const admin = wireAdmin({
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => "00000000-0000-4000-8000-000000000001" },
    clock: { now: () => new Date(0) },
  });
  const staff: Principal = { id: "staff-1", kind: "staff", roles: ["admin"], tenantId: "tenant-1" };
  const orderId = "00000000-0000-4000-8000-000000000002";
  expect((await admin.orders.orderRefunds(staff, { tenantId: "tenant-1", orderId })).body).toEqual(
    [],
  );
  expect(
    (await admin.orders.refundTotalsOf(staff, { tenantId: "tenant-1", orderIds: [orderId] })).body,
  ).toEqual(new Map());
});

import { beforeEach, describe, expect, it } from "vitest";
import { RoleTableAccessControl } from "@platform/auth";
import type { Clock, Principal } from "@platform/contracts";
import { JsonEventSerializer } from "@platform/domain-events";
import {
  InMemoryReturnOrders,
  InMemoryTenantScopedUnitOfWork,
  NO_RETURN_REFUNDS,
  wireReturns,
  type ReturnsController,
} from "@platform/returns";
import { InMemoryAuditTrail } from "../infrastructure/in-memory-audit-trail";
import { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";
import { LiveStaffAccessControl, type StaffAccessSnapshot } from "./live-staff-access-control";
import { ReturnsAdminController } from "./returns.admin-controller";

const TENANT = "shop-a";
const ORDER = "00000000-0000-4000-8000-00000000000a";
const LINE = "00000000-0000-4000-8000-000000000001";
const clock: Clock = { now: () => new Date("2026-07-05T00:00:00.000Z") };

const staff = (role: "admin" | "operator" | "viewer"): Principal => ({
  id: `staff-${role}`,
  kind: "staff",
  tenantId: TENANT,
  roles: [role],
});
const live = (...roles: string[]): StaffAccessSnapshot => ({
  active: true,
  roles,
  roleKeys: [],
});

beforeEach(() => {
  expect.hasAssertions();
});

/**
 * The real facade over the real role table, live staff check, guard, audit trail and in-memory Returns context, with
 * one return already at `items_accepted`. Every call that reaches the context after the fixture is recorded.
 */
async function setup() {
  const orders = new InMemoryReturnOrders();
  orders.seed(TENANT, ORDER, [
    {
      orderItemRef: LINE,
      productRef: "00000000-0000-4000-8000-000000000002",
      variantRef: null,
      quantity: 2,
    },
  ]);
  const unitOfWork = new InMemoryTenantScopedUnitOfWork();
  let openTransactions = 0;
  /** Per Payments call: how many transactions were still open. */
  const refunds: number[] = [];
  const wired = wireReturns({
    serializer: new JsonEventSerializer(),
    idGenerator: { generate: () => crypto.randomUUID() },
    clock,
    orders,
    tenantUnitOfWork: {
      run: async (tenantId, work) => {
        openTransactions += 1;
        try {
          return await unitOfWork.run(tenantId, work);
        } finally {
          openTransactions -= 1;
        }
      },
    },
    paymentsPort: {
      readRefunds: (_orderRef, returnIds) =>
        Promise.resolve(new Map(returnIds.map((id) => [id, NO_RETURN_REFUNDS]))),
      requestRefund: () => {
        refunds.push(openTransactions);
        return Promise.resolve({ state: "completed" });
      },
    },
  });

  const context = wired.returns;
  const actorId = "staff-admin";
  const created = await context.create({
    tenantId: TENANT,
    orderRef: ORDER,
    items: [{ orderItemRef: LINE, quantity: 1, reasonCode: "defective" }],
  });
  const returnId = (created.body as { returnId: string }).returnId;
  const target = { tenantId: TENANT, returnId };
  const walk = [
    created,
    await context.decision({ ...target, approved: true }),
    await context.rma({ ...target, rmaNumber: "RMA-1" }),
    await context.markReceived({ ...target, actorId }),
    await context.inspection({
      ...target,
      actorId,
      itemRef: LINE,
      passed: true,
      confirmedQuantity: 1,
    }),
    await context.acceptDecision({
      ...target,
      actorId,
      items: [{ orderItemRef: LINE, disposition: "discard" }],
    }),
  ];
  expect(walk.map((reply) => reply.status)).toEqual([201, 200, 200, 200, 200, 200]);

  const calls: string[] = [];
  const recorded = new Proxy(context, {
    get: (real, property) => {
      const method = real[property as keyof ReturnsController] as (input: unknown) => unknown;
      return (input: unknown) => {
        calls.push(String(property));
        return method.call(real, input);
      };
    },
  });
  /** What Security says NOW, per staff id; an absent id reads as "no such member". */
  const members = new Map<string, StaffAccessSnapshot>(
    (["admin", "operator", "viewer"] as const).map((role) => [`staff-${role}`, live(role)]),
  );
  const auditTrail = new InMemoryAuditTrail();
  let readerDown = false;
  const guard = new AdminGuard({
    accessControl: new LiveStaffAccessControl({
      inner: new RoleTableAccessControl(),
      reader: {
        read: (_tenantId, id) =>
          readerDown
            ? Promise.reject(new Error("security unreachable"))
            : Promise.resolve(members.get(id) ?? null),
      },
      clock,
      ttlMs: 0,
    }),
    auditTrail,
    clock,
  });
  const facade = new ReturnsAdminController({ returns: recorded, guard });
  const audit = () => auditTrail.snapshot().map((entry) => `${entry.permission}:${entry.decision}`);
  const status = async () => (await wired.repository.findById(returnId, TENANT))?.status.value;

  return {
    facade,
    returnId,
    target,
    calls,
    refunds,
    members,
    audit,
    status,
    breakReader: () => {
      readerDown = true;
    },
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;
type Call = (s: Setup, principal: Principal) => Promise<AdminResponse>;

const refund: Call = (s, principal) =>
  s.facade.resolution(principal, {
    ...s.target,
    outcome: "refund",
    amountMinor: 500,
    currency: "EGP",
  });

const MUTATIONS: readonly (readonly [string, string, Call])[] = [
  [
    "create",
    "returns:create",
    (s, p) =>
      s.facade.create(p, {
        tenantId: TENANT,
        orderRef: ORDER,
        items: [{ orderItemRef: LINE, quantity: 1, reasonCode: "defective" }],
      }),
  ],
  ["decision", "returns:decision", (s, p) => s.facade.decision(p, { ...s.target, approved: true })],
  ["rma", "returns:rma", (s, p) => s.facade.rma(p, { ...s.target, rmaNumber: "RMA-2" })],
  [
    "receive",
    "returns:receive",
    (s, p) => s.facade.receive(p, { ...s.target, source: "dock", callbackId: "c-1" }),
  ],
  ["markReceived", "returns:receive", (s, p) => s.facade.markReceived(p, s.target)],
  [
    "inspection",
    "returns:inspection",
    (s, p) =>
      s.facade.inspection(p, { ...s.target, itemRef: LINE, passed: true, confirmedQuantity: 1 }),
  ],
  ["rejectItems", "returns:accept", (s, p) => s.facade.rejectItems(p, s.target)],
  ["accept", "returns:accept", (s, p) => s.facade.accept(p, s.target)],
  [
    "acceptDecision",
    "returns:accept",
    (s, p) =>
      s.facade.acceptDecision(p, {
        ...s.target,
        items: [{ orderItemRef: LINE, disposition: "discard" }],
      }),
  ],
  [
    "advance",
    "returns:advance",
    (s, p) => s.facade.advance(p, { ...s.target, toStatus: "closed" }),
  ],
  ["resolution", "returns:resolution", refund],
];

const READS: readonly (readonly [string, string, Call])[] = [
  [
    "getByOrder",
    "returns:read",
    (s, p) => s.facade.getByOrder(p, { tenantId: TENANT, orderRef: ORDER }),
  ],
  [
    "listByOrder",
    "returns:read",
    (s, p) => s.facade.listByOrder(p, { tenantId: TENANT, orderRef: ORDER }),
  ],
];

describe("ReturnsAdminController authorization", () => {
  it.each(MUTATIONS)(
    "a viewer is refused %s on %s alone, audited, before any use case",
    async (_name, permission, call) => {
      const s = await setup();
      const reply = await call(s, staff("viewer"));
      expect(reply.status).toBe(403);
      // one record: a caller without the returns permission is never even asked for payments:refund
      expect(s.audit()).toEqual([`${permission}:deny`]);
      expect(s.calls).toEqual([]);
      expect(s.refunds).toEqual([]);
    },
  );

  it.each(READS)("a viewer may %s", async (name, permission, call) => {
    const s = await setup();
    expect((await call(s, staff("viewer"))).status).toBe(200);
    expect(s.audit()).toEqual([`${permission}:allow`]);
    expect(s.calls).toEqual([name]);
  });

  it.each([
    ["suspended", (s: Setup) => s.members.set("staff-admin", { ...live("admin"), active: false })],
    ["removed", (s: Setup) => s.members.delete("staff-admin")],
    ["unreadable", (s: Setup) => s.breakReader()],
  ])("a %s admin whose token still says admin is refused every route", async (_state, revoke) => {
    const s = await setup();
    revoke(s);
    for (const [name, , call] of [...MUTATIONS, ...READS]) {
      expect([name, (await call(s, staff("admin"))).status]).toEqual([name, 403]);
    }
    expect(s.calls).toEqual([]);
    expect(s.refunds).toEqual([]);
    expect(await s.status()).toBe("items_accepted");
  });

  it("an operator refund is 403 on payments:refund: audited, no use case, no Payments call, still items_accepted", async () => {
    const s = await setup();
    const reply = await refund(s, staff("operator"));
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({
      code: "FORBIDDEN",
      message: 'Missing permission "payments:refund"',
    });
    expect(s.audit()).toEqual(["returns:resolution:allow", "payments:refund:deny"]);
    expect(s.calls).toEqual([]);
    expect(s.refunds).toEqual([]);
    expect(await s.status()).toBe("items_accepted");
  });

  it("an admin demoted to operator is refused the refund at once, whatever the token still says", async () => {
    const s = await setup();
    s.members.set("staff-admin", live("operator"));
    const token: Principal = { ...staff("admin"), roles: ["admin", "operator"] };
    expect((await refund(s, token)).status).toBe(403);
    expect(s.audit()).toEqual(["returns:resolution:allow", "payments:refund:deny"]);
    expect(s.refunds).toEqual([]);
  });

  it("an admin refund is 200, audited on both permissions, and reaches Payments only after the commit", async () => {
    const s = await setup();
    const reply = await refund(s, staff("admin"));
    expect(reply).toEqual({
      status: 200,
      body: { returnId: s.returnId, status: "refund_requested" },
    });
    expect(s.audit()).toEqual(["returns:resolution:allow", "payments:refund:allow"]);
    expect(s.calls).toEqual(["resolution"]);
    expect(s.refunds).toEqual([0]);
  });

  it.each(["replacement", "repair"] as const)(
    "an operator %s is 200 on returns:resolution alone",
    async (outcome) => {
      const s = await setup();
      const reply = await s.facade.resolution(staff("operator"), { ...s.target, outcome });
      expect(reply.status).toBe(200);
      expect(s.audit()).toEqual(["returns:resolution:allow"]);
      expect(s.refunds).toEqual([]);
      expect(await s.status()).toBe(`${outcome}_requested`);
    },
  );
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@platform/utils";
import type { ActorLabelReader } from "../interfaces/actor-label-reader";
import { returnsRoutes } from "./returns-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  operatorStaff,
  placeTestOrderWithLines,
  viewerStaff,
} from "./testing/orders-harness";

/*
 * Wave 3b-1b-3 — the plural returns read names the staff it carries: one tenant-scoped label lookup per request, a
 * label beside each actor id, nothing when there is no name to give. The singular read is unchanged.
 */
const PRODUCT = "00000000-0000-4000-8000-0000000000b1";

/** What each tenant calls its staff: another tenant's name for the same id must never be used. */
const NAMES: Record<string, Record<string, string>> = {
  [HARNESS_TENANT]: { "staff-admin": "Amira", "staff-op": "Omar" },
  "shop-b": { "staff-admin": "Mallory", "staff-op": "Mallory" },
};

let calls: { tenantId: string; ids: readonly string[] }[] = [];
let answer: (tenantId: string, ids: readonly string[]) => Promise<ReadonlyMap<string, string>>;
const named = async (tenantId: string, ids: readonly string[]) =>
  new Map(
    ids.flatMap((id) => {
      const name = NAMES[tenantId]?.[id];
      return name === undefined ? [] : [[id, name] as const];
    }),
  );
const actorLabels: ActorLabelReader = {
  labels: (tenantId, ids) => {
    calls.push({ tenantId, ids });
    return answer(tenantId, ids);
  },
};

type Person = { actorId: string | null; actorLabel?: string } | null;
interface Listed {
  items: {
    receipt: Person;
    rejection: Person;
    acceptDecision: Person;
    items: { inspection: Person }[];
  }[];
}

/** An order with two returns: one received, inspected and accepted; the other received, inspected and rejected. */
async function twoDecided(open = false) {
  const admin = buildOrdersAdmin();
  const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
    { productId: PRODUCT, quantity: 3, variantRef: "variant-1" },
  ]);
  const routes = returnsRoutes({ ...admin, actorLabels });
  const line = lineRefs[0] ?? "";
  const create = async () => {
    const made = await callRoute(
      routes,
      "POST",
      "/returns",
      {
        body: {
          orderRef: orderId,
          items: [{ orderItemRef: line, quantity: 1, reasonCode: "defective" }],
        },
      },
      operatorStaff,
    );
    return (made.body as { returnId: string }).returnId;
  };
  const post = async (returnId: string, action: string, body: unknown, who = adminStaff) => {
    const reply = await callRoute(
      routes,
      "POST",
      `/returns/:returnId/${action}`,
      { params: { returnId }, body },
      who,
    );
    expect([action, reply.status]).toEqual([action, 200]);
  };
  if (open) await create();
  else {
    for (const end of ["accept-decision", "reject-items"] as const) {
      const returnId = await create();
      await post(returnId, "decision", { approved: true });
      await post(returnId, "rma", { rmaNumber: `RMA-${end}` });
      await post(returnId, "mark-received", {}, operatorStaff);
      await post(returnId, "inspection", { itemRef: line, passed: true, confirmedQuantity: 1 });
      await post(
        returnId,
        end,
        end === "accept-decision"
          ? { items: [{ orderItemRef: line, disposition: "discard" }] }
          : {},
        end === "accept-decision" ? adminStaff : operatorStaff,
      );
    }
  }
  const get = async (path: "/orders/:orderId/returns" | "/orders/:orderId/return") => {
    const reply = await callRoute(routes, "GET", path, { params: { orderId } }, viewerStaff);
    expect(reply.status).toBe(200);
    return reply.body;
  };
  return { list: async () => (await get("/orders/:orderId/returns")) as Listed, get };
}

const people = (listed: Listed) =>
  listed.items.flatMap((r) => [
    r.receipt,
    r.rejection,
    r.acceptDecision,
    ...r.items.map((line) => line.inspection),
  ]);
const carried = (listed: Listed) =>
  people(listed)
    .filter((person) => person !== null)
    .map((person) => [person.actorId, person.actorLabel]);

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  expect.hasAssertions();
  calls = [];
  answer = named;
  warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("staff names on the plural returns read", () => {
  it("labels every actor it carries with one lookup, in the caller's tenant only", async () => {
    const { list } = await twoDecided();
    const listed = await list();
    const labelled = carried(listed);
    // receipt and inspection of both, one rejection, one accept decision
    expect(labelled).toHaveLength(6);
    for (const [actorId, label] of labelled) {
      expect(label).toBe(NAMES[HARNESS_TENANT]![actorId!]);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tenantId).toBe(HARNESS_TENANT);
    expect([...calls[0]!.ids].sort()).toEqual(["staff-admin", "staff-op"]);
    expect(JSON.stringify(listed)).not.toMatch(/Mallory|email|"roles?"/);
    expect(warn).not.toHaveBeenCalled();
  });

  it("asks for no names when the list carries no actor", async () => {
    const { list } = await twoDecided(true);
    expect(carried(await list())).toEqual([]);
    expect(calls).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("answers without names when the lookup fails, and warns without any name", async () => {
    answer = () => Promise.reject(new Error("no row for Omar <omar@example.test>"));
    const { list } = await twoDecided();
    const labelled = carried(await list());
    expect(labelled).toHaveLength(6);
    expect(labelled.map(([, label]) => label)).toEqual(Array(6).fill(undefined));
    // the tenant and a fixed code: an exception's text can carry a name or an address
    expect(warn.mock.calls).toEqual([
      [
        "return staff names unavailable",
        { tenantId: HARNESS_TENANT, code: "ACTOR_LABELS_UNAVAILABLE" },
      ],
    ]);
  });

  it.each([
    ["a missing account", [["staff-admin", "Amira"]]],
    [
      "a blank name",
      [
        ["staff-admin", "Amira"],
        ["staff-op", "   "],
      ],
    ],
    [
      "the account's own id as the name",
      [
        ["staff-admin", "Amira"],
        ["staff-op", "staff-op"],
      ],
    ],
    // an invited account's display name is its address until somebody renames it
    [
      "an address as the name",
      [
        ["staff-admin", "Amira"],
        ["staff-op", "omar@example.test"],
      ],
    ],
  ] as [string, [string, string][]][])(
    "leaves the label out for %s, which is ordinary and not warned about",
    async (_n, known) => {
      answer = async () => new Map(known);
      const { list } = await twoDecided();
      const listed = await list();
      for (const [actorId, label] of carried(listed)) {
        expect(label).toBe(actorId === "staff-admin" ? "Amira" : undefined);
      }
      expect(JSON.stringify(listed)).not.toContain("@");
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("leaves the singular read as it was: no label and no lookup", async () => {
    const { get } = await twoDecided();
    calls = [];
    const newest = await get("/orders/:orderId/return");
    expect(JSON.stringify(newest)).toContain("staff-op");
    expect(JSON.stringify(newest)).not.toContain("actorLabel");
    expect(calls).toEqual([]);
  });
});

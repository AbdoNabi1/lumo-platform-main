import { beforeEach, describe, expect, it, vi } from "vitest";
import { acceptFingerprint } from "./pending-operation";
import {
  CONTRADICTORY_LISTS,
  ITEM_1,
  LINE_A,
  ORDER_ID,
  OTHER_RETURN_ID,
  RETURN_ID,
  returnJson,
  returnListJson,
} from "./test-fixtures";

const api = vi.hoisted(() => ({ fetchReturnsByOrder: vi.fn() }));
vi.mock("@/lib/api/returns", () => api);
const orders = vi.hoisted(() => ({ fetchOrder: vi.fn() }));
vi.mock("@/lib/api/orders", () => orders);

const { readPosted, readTarget, readReturns, guardReturnWrite } = await import("./write-guard");

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

const POSTED = { returnsUiVersion: "w3b1b3", idempotencyKey: "key-1", orderId: ORDER_ID };
const TARGET = { orderId: ORDER_ID, returnId: RETURN_ID, expectedVersion: 3 };
const lines = [{ ref: LINE_A, disposition: "restock" as const, itemId: ITEM_1 }];

function serve(overrides: Record<string, unknown> = {}): void {
  api.fetchReturnsByOrder.mockResolvedValue({ outcome: "ok", list: returnListJson(overrides) });
}

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  serve();
});

describe("the posted fields (an old form posts none of them)", () => {
  it("reads key and order only with the current UI version", () => {
    expect(readPosted(form(POSTED))).toEqual({ key: "key-1", orderId: ORDER_ID });
  });

  it.each([
    ["no UI version", { idempotencyKey: "key-1", orderId: ORDER_ID }],
    ["an old UI version", { ...POSTED, returnsUiVersion: "w3b1b2" }],
    ["no key", { returnsUiVersion: "w3b1b3", orderId: ORDER_ID }],
    ["an empty key", { ...POSTED, idempotencyKey: "" }],
    ["a key over 200 characters", { ...POSTED, idempotencyKey: "k".repeat(201) }],
    ["no order", { returnsUiVersion: "w3b1b3", idempotencyKey: "key-1" }],
  ])("refuses %s", (_name, fields) => {
    expect(readPosted(form(fields as Record<string, string>))).toBeNull();
  });

  it("reads the targeted return and the version the page showed", () => {
    expect(readTarget(form({ returnId: RETURN_ID, expectedVersion: "0" }))).toEqual({
      returnId: RETURN_ID,
      expectedVersion: 0,
    });
    for (const fields of [
      { returnId: RETURN_ID },
      { expectedVersion: "1" },
      { returnId: RETURN_ID, expectedVersion: "" },
      { returnId: RETURN_ID, expectedVersion: "1.5" },
      { returnId: RETURN_ID, expectedVersion: "-1" },
    ]) {
      expect(readTarget(form(fields as Record<string, string>))).toBeNull();
    }
  });
});

describe("readReturns (capability, re-read per action, fails closed)", () => {
  it("answers the list on ok without reading the order", async () => {
    expect(await readReturns(ORDER_ID)).toEqual({ ok: true, list: returnListJson() });
    expect(api.fetchReturnsByOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(orders.fetchOrder).not.toHaveBeenCalled();
  });

  it.each([{ outcome: "unauthorized" }, { outcome: "error", message: "x" }])(
    "refuses on $outcome",
    async (read) => {
      api.fetchReturnsByOrder.mockResolvedValue(read);
      expect(await readReturns(ORDER_ID)).toEqual({
        ok: false,
        refusal: "capabilityUnavailable",
      });
    },
  );

  it("says `update required` for a missing route only once the order itself reads", async () => {
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "legacy" });
    orders.fetchOrder.mockResolvedValue({ outcome: "ok", order: {} });
    expect(await readReturns(ORDER_ID)).toEqual({ ok: false, refusal: "updateRequired" });
    orders.fetchOrder.mockResolvedValue({ outcome: "not_found" });
    expect(await readReturns(ORDER_ID)).toEqual({ ok: false, refusal: "capabilityUnavailable" });
  });

  it("refuses when the read throws", async () => {
    api.fetchReturnsByOrder.mockRejectedValue(new Error("boom"));
    expect(await readReturns(ORDER_ID)).toEqual({ ok: false, refusal: "capabilityUnavailable" });
  });
});

describe("guardReturnWrite (ownership and staleness)", () => {
  it("passes a current return of THAT order, whatever its id's letter case", async () => {
    const guard = await guardReturnWrite({ ...TARGET, returnId: RETURN_ID.toUpperCase() });
    expect(guard).toMatchObject({ ok: true, returnRequest: { id: RETURN_ID, version: 3 } });
  });

  it("refuses a return that is not in this order's list (forged orderId or returnId)", async () => {
    expect(await guardReturnWrite({ ...TARGET, returnId: OTHER_RETURN_ID })).toEqual({
      ok: false,
      refusal: "notFound",
    });
  });

  it("names an unreadable return instead of calling it missing", async () => {
    serve({ items: [], unreadable: [{ returnId: RETURN_ID, orderRef: ORDER_ID }] });
    expect(await guardReturnWrite(TARGET)).toEqual({ ok: false, refusal: "unreadable" });
  });

  it.each([2, 4])(
    "refuses version %i against a stored 3, stating where it is now",
    async (seen) => {
      expect(await guardReturnWrite({ ...TARGET, expectedVersion: seen })).toEqual({
        ok: false,
        refusal: "staleVersion",
        returnRequest: returnJson(),
        details: { code: "RETURN_STALE", currentVersion: 3, currentStatus: "requested" },
      });
    },
  );

  it("lets an unchanged ambiguous accept retry through with its ORIGINAL version", async () => {
    serve({ items: [returnJson({ status: "closed", version: 9 })] });
    const fingerprint = (await acceptFingerprint(RETURN_ID, 3, lines))!;
    expect(await guardReturnWrite(TARGET, { fingerprint, lines })).toMatchObject({ ok: true });
  });

  it.each([
    ["an edited choice", [{ ...lines[0]!, disposition: "discard" as const }], 3],
    ["a rebased version", lines, 4],
  ])("does not let %s use the retry exception", async (_name, edited, version) => {
    serve({ items: [returnJson({ status: "closed", version: 9 })] });
    const fingerprint = (await acceptFingerprint(RETURN_ID, 3, lines))!;
    const guard = await guardReturnWrite(
      { ...TARGET, expectedVersion: version },
      { fingerprint, lines: edited },
    );
    expect(guard).toMatchObject({ ok: false, refusal: "staleVersion" });
  });

  it("never lets a version AHEAD of the server through as a retry", async () => {
    const fingerprint = (await acceptFingerprint(RETURN_ID, 5, lines))!;
    expect(
      await guardReturnWrite({ ...TARGET, expectedVersion: 5 }, { fingerprint, lines }),
    ).toMatchObject({ ok: false, refusal: "staleVersion" });
  });

  it("still checks ownership for a retry", async () => {
    const fingerprint = (await acceptFingerprint(OTHER_RETURN_ID, 3, lines))!;
    expect(
      await guardReturnWrite({ ...TARGET, returnId: OTHER_RETURN_ID }, { fingerprint, lines }),
    ).toEqual({ ok: false, refusal: "notFound" });
  });
});

describe("guardReturnWrite (a list that contradicts itself proves nothing)", () => {
  it.each(CONTRADICTORY_LISTS)("refuses to target anything in a list with %s", async (_n, list) => {
    serve(list);
    expect(await guardReturnWrite(TARGET)).toEqual({
      ok: false,
      refusal: "capabilityUnavailable",
    });
  });

  it("targets a return stored under a historical spelling of the order", async () => {
    const orderId = "abcdef00-0000-4000-8000-00000000000a";
    serve({
      orderRef: orderId,
      items: [returnJson({ orderRef: ` ${orderId.toUpperCase()}  ` })],
    });
    expect(await guardReturnWrite({ ...TARGET, orderId })).toMatchObject({ ok: true });
  });
});

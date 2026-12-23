import { beforeEach, describe, expect, it, vi } from "vitest";
import { leftAttemptOpen, unconfirmedMessage } from "@/lib/returns/open-attempt";
import {
  acceptFingerprint,
  beginPending,
  createFingerprint,
  readPending,
  settlePending,
  type PendingScope,
} from "@/lib/returns/pending-operation";
import {
  CONTRADICTORY_LISTS,
  ITEM_1,
  LINE_A,
  LINE_B,
  ORDER_ID,
  OTHER_RETURN_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
  WAREHOUSE_ID,
} from "@/lib/returns/test-fixtures";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

const api = vi.hoisted(() => ({
  fetchReturnsByOrder: vi.fn(),
  submitAcceptDecision: vi.fn(),
  submitClose: vi.fn(),
  submitCreateReturn: vi.fn(),
  submitDecision: vi.fn(),
  submitInspection: vi.fn(),
  submitMarkReceived: vi.fn(),
  submitRejectItems: vi.fn(),
  submitResolution: vi.fn(),
  submitRma: vi.fn(),
}));
vi.mock("@/lib/api/returns", () => api);
const orders = vi.hoisted(() => ({ fetchOrder: vi.fn() }));
vi.mock("@/lib/api/orders", () => orders);
const auth = vi.hoisted(() => ({ readSession: vi.fn() }));
vi.mock("@/lib/auth/session", () => auth);
const next = vi.hoisted(() => ({ revalidatePath: vi.fn(), locale: "en" }));
vi.mock("next/cache", () => ({ revalidatePath: next.revalidatePath }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => ({ value: next.locale }) }),
}));

const actions = await import("./actions");

type Fields = readonly (readonly [string, string])[];

function form(fields: Record<string, string>, extra: Fields = []): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  for (const [key, value] of extra) data.append(key, value);
  return data;
}

const IDLE = { status: "idle" } as const;
/** The account the page was opened with, and who is signed in while it posts. */
const SESSION = { tenantId: "tenant-1", principalId: "staff-1", roles: ["operator"] };
const ACCOUNT = { pageTenantId: "tenant-1", pagePrincipalId: "staff-1" };
const POSTED = {
  returnsUiVersion: "w3b1b3",
  idempotencyKey: "key-1",
  orderId: ORDER_ID,
  ...ACCOUNT,
};
const TARGET = { ...POSTED, returnId: RETURN_ID, expectedVersion: "3" };
const SCREENS = [
  "/inventory",
  "/orders",
  `/orders/${ORDER_ID}`,
  `/orders/${ORDER_ID}/returns`,
  "/products",
  "/products/[productId]",
];

function revalidated(): string[] {
  return next.revalidatePath.mock.calls.map((call) => String(call[0])).sort();
}

const WRITE_NAMES = [
  "submitAcceptDecision",
  "submitClose",
  "submitCreateReturn",
  "submitDecision",
  "submitInspection",
  "submitMarkReceived",
  "submitRejectItems",
  "submitResolution",
  "submitRma",
] as const;

/** Every write route call. A refusal before the API must leave this at zero. */
function writeCalls(): number {
  return WRITE_NAMES.reduce((total, name) => total + api[name].mock.calls.length, 0);
}

function serve(overrides: Record<string, unknown> = {}): void {
  api.fetchReturnsByOrder.mockResolvedValue({ outcome: "ok", list: returnListJson(overrides) });
}

function serveReturn(overrides: Record<string, unknown> = {}): void {
  serve({ items: [returnJson(overrides)] });
}

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  next.locale = "en";
  serve();
  auth.readSession.mockResolvedValue(SESSION);
  orders.fetchOrder.mockResolvedValue({ outcome: "ok", order: {} });
});

const CREATE_FIELDS = {
  includeItem: LINE_A,
  [`quantity_${LINE_A}`]: "2",
  [`reasonCode_${LINE_A}`]: "damaged",
};
const ACCEPT_FIELDS = {
  lineRef: LINE_A,
  [`disposition_${LINE_A}`]: "restock",
  [`itemId_${LINE_A}`]: ITEM_1,
};
const ACCEPT_LINES = [{ ref: LINE_A, disposition: "restock" as const, itemId: ITEM_1 }];

const ACCEPTED_LINE = {
  orderItemRef: LINE_A,
  disposition: "restock",
  requestedQuantity: 2,
  appliedQuantity: 1,
  shortfall: 1,
  outcome: "capped",
  itemId: ITEM_1,
  warehouseId: WAREHOUSE_ID,
};

/**
 * Every write: its action, the form of a current page, the api function, the arguments it must get (the POSTED key
 * last), the proven answer and what success says.
 */
const WRITES = [
  {
    name: "create",
    action: actions.createReturnAction,
    fields: { ...POSTED, ...CREATE_FIELDS },
    write: "submitCreateReturn",
    args: [
      {
        orderRef: ORDER_ID,
        items: [{ orderItemRef: LINE_A, quantity: 2, reasonCode: "damaged" }],
      },
      "key-1",
    ],
    answer: { returnId: RETURN_ID, status: "requested", replay: false },
    result: { operation: "create", returnId: RETURN_ID, replay: false },
  },
  {
    name: "decision",
    action: actions.decideReturnAction,
    fields: { ...TARGET, approved: "false", note: "no" },
    write: "submitDecision",
    args: [RETURN_ID, { approved: false, note: "no" }, "key-1"],
    answer: { returnId: RETURN_ID, status: "rejected" },
    result: { operation: "decision", returnId: RETURN_ID },
  },
  {
    name: "rma",
    action: actions.generateRmaAction,
    fields: { ...TARGET, rmaNumber: "R-1" },
    write: "submitRma",
    args: [RETURN_ID, "R-1", "key-1"],
    answer: { returnId: RETURN_ID, status: "rma_generated" },
    result: { operation: "rma", returnId: RETURN_ID },
  },
  {
    name: "mark received",
    action: actions.markReceivedAction,
    fields: TARGET,
    write: "submitMarkReceived",
    args: [RETURN_ID, { expectedVersion: 3 }, "key-1"],
    answer: { returnId: RETURN_ID, status: "package_received", duplicate: false, version: 4 },
    result: { operation: "mark-received", returnId: RETURN_ID },
  },
  {
    name: "inspection",
    action: actions.recordInspectionAction,
    fields: { ...TARGET, itemRef: LINE_A, passed: "true", confirmedQuantity: "2" },
    write: "submitInspection",
    args: [
      RETURN_ID,
      { itemRef: LINE_A, passed: true, confirmedQuantity: 2, expectedVersion: 3 },
      "key-1",
    ],
    answer: {
      returnId: RETURN_ID,
      status: "package_received",
      changed: true,
      completed: false,
      version: 4,
    },
    result: { operation: "inspection", returnId: RETURN_ID },
  },
  {
    name: "reject items",
    action: actions.rejectItemsAction,
    fields: { ...TARGET, note: "broken" },
    write: "submitRejectItems",
    args: [RETURN_ID, { note: "broken", expectedVersion: 3 }, "key-1"],
    answer: { returnId: RETURN_ID, status: "items_rejected", version: 4 },
    result: { operation: "reject-items", returnId: RETURN_ID },
  },
  {
    name: "accept decision",
    action: actions.acceptDecisionAction,
    fields: { ...TARGET, ...ACCEPT_FIELDS },
    write: "submitAcceptDecision",
    args: [
      RETURN_ID,
      {
        lines: [{ orderItemRef: LINE_A, disposition: "restock", itemId: ITEM_1, quantity: 2 }],
        expectedVersion: 3,
      },
      "key-1",
    ],
    answer: {
      returnId: RETURN_ID,
      status: "items_accepted",
      version: 4,
      replay: false,
      lines: [ACCEPTED_LINE],
    },
    result: {
      operation: "accept-decision",
      returnId: RETURN_ID,
      status: "items_accepted",
      replay: false,
      lines: [ACCEPTED_LINE],
    },
  },
  {
    name: "close",
    action: actions.advanceReturnAction,
    fields: { ...TARGET, toStatus: "closed" },
    write: "submitClose",
    args: [RETURN_ID, "key-1"],
    answer: { returnId: RETURN_ID, status: "closed" },
    result: { operation: "close", returnId: RETURN_ID },
  },
  {
    name: "resolution",
    action: actions.resolveReturnAction,
    fields: { ...TARGET, outcome: "replacement" },
    write: "submitResolution",
    args: [RETURN_ID, { outcome: "replacement" }, "key-1"],
    answer: { returnId: RETURN_ID, status: "replacement_requested" },
    result: {
      operation: "resolution",
      returnId: RETURN_ID,
      outcome: "replacement",
      amountMinor: null,
      currency: null,
    },
  },
] as const;

const RELOAD = (message: string) => ({
  status: "error",
  message,
  fieldErrors: {},
  kind: "reload",
  sent: false,
  pending: "keep",
});

describe.each(WRITES)("$name", ({ action, fields, write, args, answer, result, name }) => {
  const submit = (override: Record<string, string> = {}) =>
    action(IDLE, form({ ...fields, ...override }));
  const prove = () => api[write].mockResolvedValue({ outcome: "ok", data: answer });

  it("sends the POSTED key, the same one on a retry, and revalidates every screen", async () => {
    prove();
    expect(await submit()).toEqual({ status: "success", result });
    expect(api[write]).toHaveBeenLastCalledWith(...args);
    expect(revalidated()).toEqual(SCREENS);

    await submit();
    expect(api[write]).toHaveBeenLastCalledWith(...args);
    await submit({ idempotencyKey: "key-2" });
    expect(api[write].mock.lastCall?.at(-1)).toBe("key-2");
    expect(writeCalls()).toBe(3);
  });

  it("refuses an old page with a visible `reload` and calls nothing", async () => {
    const needed = ["returnsUiVersion", "idempotencyKey"];
    if (name !== "create") needed.push("expectedVersion", "returnId");
    for (const missing of needed) {
      expect(await submit({ [missing]: "" })).toEqual(RELOAD(en.returnGuard.reloadRequired));
    }
    next.locale = "ar";
    expect(await submit({ returnsUiVersion: "w3b1b2" })).toEqual(
      RELOAD(ar.returnGuard.reloadRequired),
    );
    expect(writeCalls()).toBe(0);
    expect(api.fetchReturnsByOrder).not.toHaveBeenCalled();
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it("fails closed when the capability read does, and on an old server", async () => {
    const reads = [
      [{ outcome: "error", message: "x" }, en.returnGuard.capabilityUnavailable],
      [{ outcome: "unauthorized" }, en.returnGuard.capabilityUnavailable],
      [{ outcome: "legacy" }, en.returnGuard.updateRequired],
    ] as const;
    for (const [read, message] of reads) {
      api.fetchReturnsByOrder.mockResolvedValue(read);
      expect(await submit()).toMatchObject({ kind: "blocked", sent: false, message });
    }
    expect(writeCalls()).toBe(0);
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it("revalidates after a refusal, an unknown answer and a throw, keeping code and details", async () => {
    const details = { currentVersion: 9, currentStatus: "closed" };
    api[write].mockResolvedValue({
      outcome: "conflict",
      message: "RETURN_STALE: server english",
      code: "RETURN_STALE",
      details,
    });
    expect(await submit()).toEqual({
      status: "error",
      message: en.returnGuard.codes.RETURN_STALE,
      fieldErrors: {},
      kind: "refused",
      sent: true,
      // only the operations that check a version after their replay check can be settled by it
      pending: ["mark received", "inspection", "reject items", "accept decision"].includes(name)
        ? "clear_if_new"
        : "keep",
      code: "RETURN_STALE",
      details: { code: "RETURN_STALE", ...details },
    });
    expect(revalidated()).toEqual(SCREENS);

    const unknown = {
      status: "error",
      message: en.returnGuard.unknownResult,
      kind: "unknown",
      sent: true,
      pending: "keep",
    };
    for (const lost of [
      () => api[write].mockResolvedValue({ outcome: "unknown" }),
      () => api[write].mockRejectedValue(new Error("socket hang up")),
    ]) {
      next.revalidatePath.mockClear();
      lost();
      expect(await submit()).toMatchObject(unknown);
      expect(revalidated()).toEqual(SCREENS);
    }

    for (const [outcome, message] of [
      ["unauthorized", en.formErrors.unauthorized],
      ["forbidden", en.formErrors.forbidden],
      ["not_found", en.returnGuard.notFound],
    ] as const) {
      next.revalidatePath.mockClear();
      api[write].mockResolvedValue({ outcome });
      expect(await submit()).toMatchObject({ message, kind: "refused", pending: "keep" });
      expect(revalidated()).toEqual(SCREENS);
    }
  });
});

describe.each(WRITES.filter((w) => w.name !== "create"))(
  "$name — ownership and staleness",
  ({ action, fields }) => {
    it("refuses a return of another order without a write", async () => {
      expect(await action(IDLE, form({ ...fields, returnId: OTHER_RETURN_ID }))).toMatchObject({
        kind: "blocked",
        message: en.returnGuard.notFound,
      });
      expect(writeCalls()).toBe(0);
      expect(next.revalidatePath).not.toHaveBeenCalled();
    });

    it("refuses a stale version before the call", async () => {
      serveReturn({ version: 4 });
      expect(await action(IDLE, form(fields))).toMatchObject({
        kind: "blocked",
        sent: false,
        pending: "keep",
        code: "RETURN_STALE",
        message: en.returnGuard.staleVersion,
        details: { currentVersion: 4 },
      });
      expect(writeCalls()).toBe(0);
    });
  },
);

describe("create", () => {
  const submit = (override: Record<string, string> = {}, extra: Fields = []) =>
    actions.createReturnAction(IDLE, form({ ...POSTED, ...CREATE_FIELDS, ...override }, extra));
  const proven = { returnId: RETURN_ID, status: "requested", replay: false };

  it("sends the note, and never a product", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await submit({ [`productRef_${LINE_A}`]: "someone-elses", [`reasonNote_${LINE_A}`]: "torn" });
    expect(api.submitCreateReturn.mock.lastCall?.[0]).toStrictEqual({
      orderRef: ORDER_ID,
      items: [{ orderItemRef: LINE_A, quantity: 2, reasonCode: "damaged", reasonNote: "torn" }],
    });
  });

  it.each([
    ["nothing ticked", { includeItem: "" }, "items"],
    ["a fractional quantity", { [`quantity_${LINE_A}`]: "1.5" }, `quantity_${LINE_A}`],
    ["a zero quantity", { [`quantity_${LINE_A}`]: "0" }, `quantity_${LINE_A}`],
    ["a blank reason", { [`reasonCode_${LINE_A}`]: "  " }, `reasonCode_${LINE_A}`],
  ])("shows a field error for %s and calls nothing", async (_name, override, at) => {
    expect(await submit(override)).toEqual({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { [at]: en.formErrors.invalid },
      kind: "input",
      sent: false,
      pending: "keep",
    });
    expect(api.fetchReturnsByOrder).not.toHaveBeenCalled();
    expect(writeCalls()).toBe(0);
  });

  it("is proven only when the refreshed list shows that return on this order with those lines", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "ok", data: proven });
    const unproven = { kind: "unknown", sent: true, pending: "keep" };

    serve({ items: [] });
    expect(await submit()).toMatchObject(unproven);
    serveReturn({ items: [returnItemJson({ quantity: 1 })] });
    expect(await submit()).toMatchObject(unproven);
    api.fetchReturnsByOrder
      .mockResolvedValueOnce({ outcome: "ok", list: returnListJson() })
      .mockResolvedValueOnce({ outcome: "error", message: "x" });
    expect(await submit()).toMatchObject(unproven);
    serve();
    expect(await submit()).toMatchObject({ status: "success" });
  });

  it("accepts a replay of a return that has moved on", async () => {
    api.submitCreateReturn.mockResolvedValue({
      outcome: "ok",
      data: { returnId: RETURN_ID, status: "closed", replay: true },
    });
    serveReturn({ status: "closed" });
    expect(await submit()).toEqual({
      status: "success",
      result: { operation: "create", returnId: RETURN_ID, replay: true },
    });
  });

  it("sends a re-entered request even when nothing is left to return (the server replays first)", async () => {
    serve({
      createRefusal: "RETURN_ORDER_NOT_SHIPPED",
      returnable: [
        {
          orderItemRef: LINE_A,
          productRef: "product-a",
          variantRef: null,
          ordered: 2,
          committed: 2,
          available: 0,
          blocked: true,
        },
      ],
    });
    api.submitCreateReturn.mockResolvedValue({ outcome: "ok", data: { ...proven, replay: true } });
    expect(await submit()).toMatchObject({ status: "success" });
    expect(api.submitCreateReturn).toHaveBeenCalledTimes(1);
  });

  it("turns a capacity refusal into its sentence and the available figures", async () => {
    const details = { lines: [{ orderItemRef: LINE_A, requested: 2, available: 1 }] };
    api.submitCreateReturn.mockResolvedValue({
      outcome: "conflict",
      message: "RETURN_QUANTITY_EXCEEDED: english",
      code: "RETURN_QUANTITY_EXCEEDED",
      details,
    });
    expect(await submit()).toMatchObject({
      message: en.returnGuard.codes.RETURN_QUANTITY_EXCEEDED,
      pending: "clear_if_new",
      details: { code: "RETURN_QUANTITY_EXCEEDED", ...details },
    });
  });

  it("marks the fields a 422 names, in our words", async () => {
    api.submitCreateReturn.mockResolvedValue({
      outcome: "invalid",
      message: "RETURN_LINE_INVALID: english",
      code: "RETURN_LINE_INVALID",
      fields: [{ field: "items.0.quantity", message: "english" }],
    });
    expect(await submit()).toMatchObject({
      message: en.returnGuard.codes.RETURN_LINE_INVALID,
      fieldErrors: { "items.0.quantity": en.formErrors.invalid },
      pending: "clear_if_new",
    });
  });
});

describe("accept decision", () => {
  const submit = (override: Record<string, string> = {}, extra: Fields = []) =>
    actions.acceptDecisionAction(IDLE, form({ ...TARGET, ...ACCEPT_FIELDS, ...override }, extra));

  it("an old accept form moves no stock: it is told to reload", async () => {
    const old = form({ ...TARGET, candidateItemRef: LINE_A, [`disposition_${LINE_A}`]: "restock" });
    expect(await actions.acceptDecisionAction(IDLE, old)).toEqual(
      RELOAD(en.returnGuard.reloadRequired),
    );
    expect(writeCalls()).toBe(0);
  });

  it.each([
    ["no choice", { [`disposition_${LINE_A}`]: "" }, []],
    ["a made-up choice", { [`disposition_${LINE_A}`]: "burn" }, []],
    ["the same line twice", {}, [["lineRef", LINE_A] as const]],
  ])("shows a field error for %s and calls nothing", async (_name, override, extra) => {
    expect(await submit(override, extra)).toMatchObject({
      kind: "input",
      fieldErrors: { [`disposition_${LINE_A}`]: en.formErrors.invalid },
    });
    expect(writeCalls()).toBe(0);
  });

  it("needs a choice for every line of the return, and none for other lines", async () => {
    serveReturn({ items: [returnItemJson(), returnItemJson({ orderItemRef: LINE_B })] });
    expect(await submit()).toMatchObject({
      kind: "input",
      fieldErrors: { [`disposition_${LINE_B}`]: en.formErrors.invalid },
    });
    serve();
    expect(
      await submit({ [`disposition_${LINE_B}`]: "discard" }, [["lineRef", LINE_B]]),
    ).toMatchObject({ kind: "input" });
    expect(writeCalls()).toBe(0);
  });

  it("reconciles a lost accept after the return closed with the ORIGINAL version and choices", async () => {
    serveReturn({ status: "closed", version: 9 });
    api.submitAcceptDecision.mockResolvedValue({
      outcome: "ok",
      data: {
        returnId: RETURN_ID,
        status: "closed",
        version: 9,
        replay: true,
        lines: [ACCEPTED_LINE],
      },
    });
    const reconcileFingerprint = (await acceptFingerprint(RETURN_ID, 3, ACCEPT_LINES))!;

    expect(await submit({ reconcileFingerprint })).toMatchObject({
      status: "success",
      result: { replay: true, status: "closed" },
    });
    expect(api.submitAcceptDecision.mock.lastCall?.[1]).toMatchObject({ expectedVersion: 3 });
    expect(api.submitAcceptDecision.mock.lastCall?.[2]).toBe("key-1");
  });

  it("never lets an edited draft use that exception", async () => {
    serveReturn({ status: "closed", version: 9 });
    const reconcileFingerprint = (await acceptFingerprint(RETURN_ID, 3, ACCEPT_LINES))!;
    expect(
      await submit({ reconcileFingerprint, [`disposition_${LINE_A}`]: "discard" }),
    ).toMatchObject({ kind: "blocked", code: "RETURN_STALE" });
    expect(await submit({ reconcileFingerprint, [`itemId_${LINE_A}`]: "" })).toMatchObject({
      code: "RETURN_STALE",
    });
    expect(writeCalls()).toBe(0);
  });

  it("asks for a location with the candidates the server named", async () => {
    const details = {
      lines: [
        {
          orderItemRef: LINE_A,
          candidates: [
            { itemId: ITEM_1, warehouseId: WAREHOUSE_ID, warehouseName: "Main", remaining: 2 },
          ],
        },
      ],
    };
    api.submitAcceptDecision.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "RESTOCK_LOCATION_REQUIRED",
      details,
    });
    expect(await submit({ [`itemId_${LINE_A}`]: "" })).toMatchObject({
      message: en.returnGuard.codes.RESTOCK_LOCATION_REQUIRED,
      details: { code: "RESTOCK_LOCATION_REQUIRED", ...details },
    });
    expect(api.submitAcceptDecision.mock.lastCall?.[1]).toMatchObject({
      lines: [{ itemId: null }],
    });
  });
});

describe("resolution: a refund DECISION is not settled money (A6-3)", () => {
  const REFUND = { ...TARGET, outcome: "refund", amountMinor: "500", currency: "EGP" };
  const submit = (override: Record<string, string> = {}) =>
    actions.resolveReturnAction(IDLE, form({ ...REFUND, ...override }));
  const accepted = () => returnListJson({ items: [returnJson({ status: "items_accepted" })] });
  const stored = (version = 4) =>
    returnListJson({
      items: [
        returnJson({
          status: "refund_requested",
          version,
          refundOutcome: "refund",
          refundAmountMinor: 500,
          refundCurrency: "EGP",
        }),
      ],
    });
  const CHECK = {
    status: "error",
    message: en.returnGuard.refundCheckPayments,
    kind: "check_payments",
  };
  const decision = { outcome: "refund", amountMinor: 500, currency: "EGP" };

  function reads(first: unknown, after: unknown): void {
    api.fetchReturnsByOrder.mockReset();
    api.fetchReturnsByOrder
      .mockResolvedValueOnce({ outcome: "ok", list: first })
      .mockResolvedValue(after);
  }

  it("reports a proven decision as a decision, with its amount", async () => {
    reads(accepted(), { outcome: "ok", list: stored() });
    api.submitResolution.mockResolvedValue({
      outcome: "ok",
      data: { returnId: RETURN_ID, status: "refund_requested" },
    });
    expect(await submit()).toEqual({
      status: "success",
      result: { operation: "resolution", returnId: RETURN_ID, ...decision },
    });
    expect(api.submitResolution).toHaveBeenCalledWith(RETURN_ID, decision, "key-1");
  });

  it.each([
    ["a thrown call", () => api.submitResolution.mockRejectedValue(new Error("lost"))],
    ["a lost reply", () => api.submitResolution.mockResolvedValue({ outcome: "unknown" })],
    [
      "a later 409",
      () =>
        api.submitResolution.mockResolvedValue({
          outcome: "conflict",
          message: "m",
          code: "BUSINESS_RULE",
        }),
    ],
    [
      "a later 422 from the ceiling check",
      () =>
        api.submitResolution.mockResolvedValue({
          outcome: "invalid",
          message: "m",
          code: "VALIDATION",
          fields: [{ field: "amountMinor", message: "english" }],
        }),
    ],
  ])("after %s, a stored decision says to check Payments, with one call only", async (_n, fail) => {
    reads(accepted(), { outcome: "ok", list: stored() });
    fail();
    expect(await submit()).toMatchObject({ ...CHECK, sent: true, pending: "clear", decision });
    expect(api.submitResolution).toHaveBeenCalledTimes(1);
    expect(revalidated()).toEqual(SCREENS);
  });

  it.each([
    ["unknown", { outcome: "unknown" }],
    ["conflict", { outcome: "conflict", message: "m", code: "BUSINESS_RULE" }],
  ])("after %s and a failed re-read it says the same and keeps the record", async (_n, answer) => {
    reads(accepted(), { outcome: "error", message: "x" });
    api.submitResolution.mockResolvedValue(answer);
    const state = await submit();
    expect(state).toMatchObject({ ...CHECK, pending: "keep" });
    expect(state).not.toHaveProperty("decision");
    expect(api.submitResolution).toHaveBeenCalledTimes(1);
  });

  it("with nothing stored, a refusal stays a refusal and a lost reply stays unknown", async () => {
    reads(accepted(), { outcome: "ok", list: accepted() });
    api.submitResolution.mockResolvedValue({
      outcome: "invalid",
      message: "m",
      code: "VALIDATION",
      fields: [{ field: "amountMinor", message: "english" }],
    });
    expect(await submit()).toMatchObject({
      kind: "refused",
      fieldErrors: { amountMinor: en.formErrors.invalid },
    });
    reads(accepted(), { outcome: "ok", list: accepted() });
    api.submitResolution.mockResolvedValue({ outcome: "unknown" });
    expect(await submit()).toMatchObject({ kind: "unknown", pending: "keep" });
  });

  it.each([
    ["the same page", "4"],
    ["a stale page", "3"],
  ])("never submits again once a refund decision is stored (%s)", async (_name, seen) => {
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "ok", list: stored(4) });
    for (const outcome of ["refund", "replacement"]) {
      expect(await submit({ expectedVersion: seen, outcome })).toMatchObject({
        ...CHECK,
        sent: false,
        decision,
      });
    }
    expect(writeCalls()).toBe(0);
  });

  it("warns from the return it already read on a stale page, without a second read", async () => {
    api.fetchReturnsByOrder
      .mockResolvedValueOnce({ outcome: "ok", list: stored(4) })
      .mockResolvedValue({ outcome: "error", message: "x" });
    expect(await submit()).toMatchObject({ ...CHECK, sent: false, pending: "clear", decision });
    expect(api.fetchReturnsByOrder).toHaveBeenCalledTimes(1);
    expect(writeCalls()).toBe(0);
  });

  it.each(["forbidden", "unauthorized"])(
    "after %s and a failed re-read it warns that the refund was not allowed",
    async (outcome) => {
      for (const locale of ["en", "ar"]) {
        next.locale = locale;
        reads(accepted(), { outcome: "error", message: "x" });
        api.submitResolution.mockResolvedValue({ outcome });
        const state = await submit();
        expect(state).toMatchObject({
          kind: "check_payments",
          sent: true,
          pending: "keep",
          message: (locale === "en" ? en : ar).returnGuard.refundNotAllowedCheckPayments,
        });
        expect(state).not.toHaveProperty("decision");
      }
    },
  );

  it.each([
    ["forbidden", en.formErrors.forbidden],
    ["unauthorized", en.formErrors.unauthorized],
  ])("a plain %s with a readable, undecided return stays a denial", async (outcome, message) => {
    reads(accepted(), { outcome: "ok", list: accepted() });
    api.submitResolution.mockResolvedValue({ outcome });
    expect(await submit()).toMatchObject({ kind: "refused", pending: "keep", message });
  });

  it("after a denial and a stored decision shows the decision", async () => {
    reads(accepted(), { outcome: "ok", list: stored() });
    api.submitResolution.mockResolvedValue({ outcome: "forbidden" });
    expect(await submit()).toMatchObject({ ...CHECK, pending: "clear", decision });
  });

  it("does not talk about Payments for a lost replacement", async () => {
    reads(accepted(), { outcome: "error", message: "x" });
    api.submitResolution.mockResolvedValue({ outcome: "unknown" });
    expect(await submit({ outcome: "replacement" })).toMatchObject({ kind: "unknown" });
  });

  it.each([
    ["no outcome", { outcome: "" }, "outcome"],
    ["a fractional amount", { amountMinor: "1.5" }, "amountMinor"],
    ["a refund without an amount", { amountMinor: "" }, "amountMinor"],
    ["a refund without a currency", { currency: "" }, "currency"],
  ])("shows a field error for %s and calls nothing", async (_name, override, at) => {
    expect(await submit(override)).toMatchObject({
      kind: "input",
      fieldErrors: { [at]: en.formErrors.invalid },
    });
    expect(writeCalls()).toBe(0);
  });
});

describe("the other inputs and the retired actions", () => {
  it("only closes through the generic transition", async () => {
    expect(
      await actions.advanceReturnAction(IDLE, form({ ...TARGET, toStatus: "approved" })),
    ).toMatchObject({ kind: "input", fieldErrors: { toStatus: en.formErrors.invalid } });
    expect(writeCalls()).toBe(0);
  });

  it.each([
    ["decision", actions.decideReturnAction, {}, "approved"],
    ["rma", actions.generateRmaAction, {}, "rmaNumber"],
    [
      "inspection",
      actions.recordInspectionAction,
      { itemRef: LINE_A, passed: "true" },
      "confirmedQuantity",
    ],
    [
      "inspection result",
      actions.recordInspectionAction,
      { itemRef: LINE_A, confirmedQuantity: "2" },
      "passed",
    ],
  ])("%s without its intent shows a field error", async (_name, action, fields, at) => {
    expect(await action(IDLE, form({ ...TARGET, ...fields }))).toMatchObject({
      kind: "input",
      fieldErrors: { [at]: en.formErrors.invalid },
    });
    expect(writeCalls()).toBe(0);
  });

  it("keeps no legacy receive, accept or outdated-form action", () => {
    const exported = actions as Record<string, unknown>;
    expect(exported["receiveReturnAction"]).toBeUndefined();
    expect(exported["acceptReturnItemsAction"]).toBeUndefined();
    expect(exported["outdatedReturnFormAction"]).toBeUndefined();
  });

  // what a page left open from before the rebuild posts
  it.each([
    [
      "accept",
      actions.acceptDecisionAction,
      { candidateItemRef: LINE_A, [`disposition_${LINE_A}`]: "restock" },
    ],
    ["resolution", actions.resolveReturnAction, { outcome: "refund", amountMinor: "100" }],
  ])("answers an old %s form with reload and calls nothing", async (_name, action, fields) => {
    const old = form({ orderId: ORDER_ID, returnId: RETURN_ID, ...fields });
    expect(await action(IDLE, old)).toEqual(RELOAD(en.returnGuard.reloadRequired));
    expect(api.fetchReturnsByOrder).not.toHaveBeenCalled();
    expect(writeCalls()).toBe(0);
  });
});

/* -- fix round 1, F2: a key a header would change is an old page, not an unkeyed create --------------------------- */

describe("the posted key", () => {
  it.each([
    ["blank", "   "],
    ["padded at the front", " key-1"],
    ["padded at the end", "key-1 "],
    ["an inner space", "key 1"],
    ["a tab", "key\t1"],
    ["a line break", "key-1\n"],
    ["a control character", "key\u00001"],
    ["not header-safe", "مفتاح"],
    ["too long", "k".repeat(201)],
  ])("that is %s reaches no API", async (_name, key) => {
    for (const [action, fields] of [
      [actions.createReturnAction, { ...POSTED, ...CREATE_FIELDS }],
      [actions.decideReturnAction, { ...TARGET, approved: "true" }],
    ] as const) {
      const state = await action(IDLE, form({ ...fields, idempotencyKey: key }));
      expect(state).toMatchObject({ kind: "reload", sent: false });
    }
    expect(api.fetchReturnsByOrder).not.toHaveBeenCalled();
    expect(writeCalls()).toBe(0);
  });

  it("that is valid is posted unchanged, at full length", async () => {
    const idempotencyKey = `!~${"k".repeat(198)}`;
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    await actions.decideReturnAction(IDLE, form({ ...TARGET, approved: "true", idempotencyKey }));
    expect(api.submitDecision).toHaveBeenCalledWith(RETURN_ID, { approved: true }, idempotencyKey);
  });
});

/* -- fix round 1, F3: membership ------------------------------------------------------------------------------- */

describe("a list that contradicts itself", () => {
  it.each(CONTRADICTORY_LISTS)("with %s reaches no targeted write", async (_name, overrides) => {
    serve(overrides);
    const state = await actions.decideReturnAction(IDLE, form({ ...TARGET, approved: "true" }));
    expect(state).toMatchObject({ kind: "blocked", sent: false, pending: "keep" });
    expect(writeCalls()).toBe(0);
  });

  it.each(CONTRADICTORY_LISTS)(
    "with %s after a create leaves it unknown and keeps the key",
    async (_name, overrides) => {
      api.fetchReturnsByOrder
        .mockResolvedValueOnce({ outcome: "ok", list: returnListJson() })
        .mockResolvedValue({ outcome: "ok", list: returnListJson(overrides) });
      api.submitCreateReturn.mockResolvedValue({
        outcome: "ok",
        data: { returnId: RETURN_ID, status: "requested", replay: false },
      });
      const state = await actions.createReturnAction(IDLE, form({ ...POSTED, ...CREATE_FIELDS }));
      expect(state).toMatchObject({ kind: "unknown", pending: "keep" });
    },
  );
});

/* -- fix round 1, F5: an inconclusive retry never retires an ambiguous create ------------------------------------ */

const NOTHING_CHANGED = /nothing (was )?changed|مفيش حاجة اتغيّرت|ماتغيّرش/i;
const LINE_INVALID = {
  outcome: "invalid",
  message: "RETURN_LINE_INVALID: english",
  code: "RETURN_LINE_INVALID",
  fields: [{ field: "items.0.productRef", message: "does not match" }],
};

const CAPACITY = {
  outcome: "conflict",
  message: "m",
  code: "RETURN_QUANTITY_EXCEEDED",
};

function tab() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

const createScope: PendingScope = {
  tenantId: "tenant-1",
  principalId: "staff-1",
  orderId: ORDER_ID,
  returnId: null,
  operation: "create",
  lineRef: null,
};

/** What the screen does around one submit: hold the slot, post its key, settle with the answer. */
async function submitHeld(storage: ReturnType<typeof tab>, locale = "en") {
  const fingerprint = await createFingerprint(ORDER_ID, [
    { orderItemRef: LINE_A, quantity: 2, reasonCode: "damaged" },
  ]);
  const held = await beginPending(storage, createScope, fingerprint);
  if (held.status !== "ready") throw new Error(held.status);
  next.locale = locale;
  const state = await actions.createReturnAction(
    IDLE,
    form({
      ...POSTED,
      ...CREATE_FIELDS,
      idempotencyKey: held.key,
      pendingReused: String(held.reused),
    }),
  );
  settlePending(storage, createScope, held, state);
  return { state, key: held.key };
}

describe("a lost create and its retries", () => {
  it("keeps ONE key through every inconclusive answer, until one succeeds", async () => {
    const storage = tab();
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    const first = await submitHeld(storage);

    for (const answer of [
      LINE_INVALID,
      { outcome: "invalid", message: "Validation failed", fields: [] },
      { outcome: "conflict", message: "Conflict" },
      { outcome: "conflict", message: "m", code: "CONCURRENCY" },
      { outcome: "conflict", message: "m", code: "SOMETHING_NEW" },
      { outcome: "forbidden" },
      { outcome: "unauthorized" },
      { outcome: "not_found" },
    ]) {
      api.submitCreateReturn.mockResolvedValue(answer);
      const { state, key } = await submitHeld(storage);
      expect(key).toBe(first.key);
      if (state.status !== "error") throw new Error("expected an error");
      expect(state.message).toContain(en.returnGuard.createUnconfirmed);
      expect(state.message).not.toMatch(NOTHING_CHANGED);
      expect(await readPending(storage, createScope)).toMatchObject({ status: "found" });
    }

    api.submitCreateReturn.mockResolvedValue({
      outcome: "ok",
      data: { returnId: RETURN_ID, status: "requested", replay: true },
    });
    const last = await submitHeld(storage);
    expect(last.state).toMatchObject({ status: "success" });
    expect(api.submitCreateReturn.mock.calls.map((call) => call[1])).toEqual(
      Array(10).fill(first.key),
    );
    expect(await readPending(storage, createScope)).toEqual({ status: "none" });
  });

  it("keeps the denial beside the warning for a reused key", async () => {
    const storage = tab();
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await submitHeld(storage);
    api.submitCreateReturn.mockResolvedValue({ outcome: "forbidden" });
    expect((await submitHeld(storage)).state).toMatchObject({
      message: `${en.formErrors.forbidden} ${en.returnGuard.createUnconfirmed}`,
    });
    expect((await submitHeld(storage, "ar")).state).toMatchObject({
      message: `${ar.formErrors.forbidden} ${ar.returnGuard.createUnconfirmed}`,
    });
  });

  it("does not say nothing changed when the guard refuses a reused create before the call", async () => {
    const storage = tab();
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await submitHeld(storage);
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "error", message: "x" });
    for (const locale of ["en", "ar"]) {
      const { state } = await submitHeld(storage, locale);
      expect(state).toMatchObject({
        kind: "blocked",
        message: [
          (locale === "en" ? en : ar).returnGuard.reasons.capabilityUnavailable,
          (locale === "en" ? en : ar).returnGuard.createUnconfirmed,
        ].join(" "),
      });
    }
    expect(await readPending(storage, createScope)).toMatchObject({ status: "found" });
  });

  it("keeps the other return's id on a submission conflict", async () => {
    const storage = tab();
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await submitHeld(storage);
    api.submitCreateReturn.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "RETURN_SUBMISSION_CONFLICT",
      details: { returnId: OTHER_RETURN_ID },
    });
    expect((await submitHeld(storage)).state).toMatchObject({
      pending: "keep",
      code: "RETURN_SUBMISSION_CONFLICT",
      details: { code: "RETURN_SUBMISSION_CONFLICT", returnId: OTHER_RETURN_ID },
    });
    expect(await readPending(storage, createScope)).toMatchObject({ status: "found" });
  });

  it("keeps the key of a reused create refused on capacity: the first call may still commit", async () => {
    const storage = tab();
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    const first = await submitHeld(storage);
    api.submitCreateReturn.mockResolvedValue(CAPACITY);
    expect((await submitHeld(storage)).state).toMatchObject({ pending: "clear_if_new" });
    expect((await submitHeld(storage)).key).toBe(first.key);
    expect(await readPending(storage, createScope)).toMatchObject({ status: "found" });
  });

  it("retires the key of a sole fresh create refused on capacity", async () => {
    const storage = tab();
    api.submitCreateReturn.mockResolvedValue(CAPACITY);
    expect((await submitHeld(storage)).state).toMatchObject({
      message: en.returnGuard.codes.RETURN_QUANTITY_EXCEEDED,
      pending: "clear_if_new",
    });
    expect(await readPending(storage, createScope)).toEqual({ status: "none" });
  });

  it("answers a first attempt's own validation refusal plainly, and drops its key", async () => {
    const storage = tab();
    api.submitCreateReturn.mockResolvedValue(LINE_INVALID);
    expect((await submitHeld(storage)).state).toMatchObject({
      message: en.returnGuard.codes.RETURN_LINE_INVALID,
      pending: "clear_if_new",
    });
    expect(await readPending(storage, createScope)).toEqual({ status: "none" });
  });
});

describe("a plain denial is marked, so no screen calls it an earlier attempt", () => {
  it.each([
    ["401", { outcome: "unauthorized" }],
    ["403", { outcome: "forbidden" }],
    ["404", { outcome: "not_found" }],
    ["409 CONCURRENCY", { outcome: "conflict", message: "m", code: "CONCURRENCY" }],
  ])("marks a %s", async (_n, refusal) => {
    api.submitDecision.mockResolvedValue(refusal);
    const state = await actions.decideReturnAction(IDLE, form({ ...TARGET, approved: "true" }));
    expect(state).toMatchObject({ plain: true, pending: "keep" });
  });

  it.each([
    ["422 CONCURRENCY", { outcome: "invalid", message: "m", code: "CONCURRENCY", fields: [] }],
    ["409 without a code", { outcome: "conflict", message: "m" }],
    ["409 BUSINESS_RULE", { outcome: "conflict", message: "m", code: "BUSINESS_RULE" }],
    ["a lost reply", { outcome: "unknown" }],
  ])("does not mark a %s", async (_n, refusal) => {
    api.submitDecision.mockResolvedValue(refusal);
    const state = await actions.decideReturnAction(IDLE, form({ ...TARGET, approved: "true" }));
    expect(state).toHaveProperty("status", "error");
    expect(state).not.toHaveProperty("plain");
  });
});

describe("what settles a targeted write", () => {
  it.each([
    ["BUSINESS_RULE", "clear_if_new"],
    ["VALIDATION", "clear_if_new"],
    ["CONCURRENCY", "keep"],
    ["RETURN_STALE", "keep"],
  ])("a decision refused with %s answers `%s`", async (code, pending) => {
    const outcome = code === "VALIDATION" ? "invalid" : "conflict";
    api.submitDecision.mockResolvedValue({ outcome, message: "m", code, fields: [] });
    const state = await actions.decideReturnAction(IDLE, form({ ...TARGET, approved: "true" }));
    expect(state).toMatchObject({ pending });
  });
});

/* -- fix round 2, G1+G2: what an answer proves, through the actions --------------------------------------------- */

type WriteCase = (typeof WRITES)[number];
const named = (name: string): WriteCase => WRITES.find((w) => w.name === name)!;

/** One submit of a targeted write as the screen does it: hold, post the held key, settle. */
async function submitTarget(
  storage: ReturnType<typeof tab>,
  operation: PendingScope["operation"],
  write: WriteCase,
  extra: Record<string, string> = {},
) {
  const at: PendingScope = { ...createScope, returnId: RETURN_ID, operation };
  // an accept record carries its version and choices, or it reads back as invalid
  const accept =
    operation === "accept-decision" ? { expectedVersion: 3, lines: ACCEPT_LINES } : undefined;
  const fingerprint =
    accept === undefined ? "same intent" : await acceptFingerprint(RETURN_ID, 3, ACCEPT_LINES);
  const held = await beginPending(storage, at, fingerprint, accept);
  if (held.status !== "ready") throw new Error(held.status);
  const state = await write.action(
    IDLE,
    form({
      ...write.fields,
      ...extra,
      idempotencyKey: held.key,
      pendingReused: String(held.reused),
    }),
  );
  return { held, state, settled: settlePending(storage, at, held, state), at };
}

describe.each([
  ["decision", "decision", {}],
  ["rma", "rma", {}],
  ["close", "close", {}],
  ["resolution", "resolution", { outcome: "replacement" }],
] as const)("a %s repeated after its cached answer is gone", (name, operation, extra) => {
  const refused = { outcome: "conflict", message: "m", code: "BUSINESS_RULE" };

  it("keeps the reused key: the refusal does not prove the first call did nothing", async () => {
    const write = named(name);
    const storage = tab();
    api[write.write].mockResolvedValue({ outcome: "unknown" });
    const first = await submitTarget(storage, operation, write, extra);
    api[write.write].mockResolvedValue(refused);
    const again = await submitTarget(storage, operation, write, extra);
    expect(again.state).toMatchObject({ kind: "refused", pending: "clear_if_new" });
    expect(again.held).toMatchObject({ key: first.held.key, reused: true });
    expect(again.settled).toMatchObject({ status: "kept" });
    expect(await readPending(storage, again.at)).toMatchObject({ status: "found" });
  });

  it("drops the key of a sole fresh refusal", async () => {
    const write = named(name);
    const storage = tab();
    api[write.write].mockResolvedValue(refused);
    expect((await submitTarget(storage, operation, write, extra)).settled).toMatchObject({
      status: "cleared",
    });
  });
});

describe("an accept that was already decided", () => {
  it("drops even a reused record on 409 RETURN_DECISION_CONFLICT", async () => {
    const storage = tab();
    const write = named("accept decision");
    serveReturn({ status: "inspection_completed", items: [returnItemJson()] });
    api.submitAcceptDecision.mockResolvedValue({ outcome: "unknown" });
    await submitTarget(storage, "accept-decision", write);
    api.submitAcceptDecision.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "RETURN_DECISION_CONFLICT",
    });
    const again = await submitTarget(storage, "accept-decision", write);
    expect(again.held.reused).toBe(true);
    expect(again.state).toMatchObject({ pending: "clear" });
    expect(again.settled).toMatchObject({ status: "cleared" });
  });

  it("adds no earlier-attempt warning to that final answer, reused or not", async () => {
    serveReturn({ status: "inspection_completed", items: [returnItemJson()] });
    api.submitAcceptDecision.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "RETURN_DECISION_CONFLICT",
      details: { returnId: RETURN_ID, stored: null },
    });
    const state = await actions.acceptDecisionAction(
      IDLE,
      form({ ...named("accept decision").fields, pendingReused: "true" }),
    );
    expect(state).toMatchObject({
      message: en.returnGuard.codes.RETURN_DECISION_CONFLICT,
      pending: "clear",
    });
  });

  it("still warns a reused accept whose conflict came under the wrong status", async () => {
    serveReturn({ status: "inspection_completed", items: [returnItemJson()] });
    api.submitAcceptDecision.mockResolvedValue({
      outcome: "invalid",
      message: "m",
      code: "RETURN_DECISION_CONFLICT",
      fields: [],
    });
    const state = await actions.acceptDecisionAction(
      IDLE,
      form({ ...named("accept decision").fields, pendingReused: "true" }),
    );
    expect(state).toMatchObject({
      message: expect.stringContaining(en.returnGuard.attemptUnconfirmed),
      pending: "keep",
    });
  });

  it("keeps a reused record on RETURN_STALE", async () => {
    const storage = tab();
    const write = named("accept decision");
    serveReturn({ status: "inspection_completed", items: [returnItemJson()] });
    api.submitAcceptDecision.mockResolvedValue({ outcome: "unknown" });
    await submitTarget(storage, "accept-decision", write);
    api.submitAcceptDecision.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "RETURN_STALE",
    });
    expect((await submitTarget(storage, "accept-decision", write)).settled).toMatchObject({
      status: "kept",
    });
  });
});

const CONFLICTS = [
  "RETURN_QUANTITY_EXCEEDED",
  "RETURN_ORDER_NOT_SHIPPED",
  "RETURN_REVIEW_REQUIRED",
  "RETURN_DECISION_CONFLICT",
  "RETURN_STALE",
  "BUSINESS_RULE",
  "RETURN_EVIDENCE_MISSING",
  "RESTOCK_LOCATION_REQUIRED",
  "RESTOCK_REVIEW_REQUIRED",
  "RESTOCK_UNAVAILABLE",
  "SHIPMENT_STOCK_PENDING",
  "RETURN_INSPECTION_CONFLICT",
];
/** Every listed code, answered with the status it never has. */
const WRONG_STATUS = [
  ...CONFLICTS.map((code) => ({ outcome: "invalid", message: "m", code, fields: [] })),
  ...["VALIDATION", "RETURN_LINE_INVALID"].map((code) => ({
    outcome: "conflict",
    message: "m",
    code,
  })),
];

describe.each(WRITES)("$name refused with a code under the wrong status", (write) => {
  it("keeps the record", async () => {
    serveReturn(
      write.name === "accept decision"
        ? { status: "inspection_completed", items: [returnItemJson()] }
        : {},
    );
    for (const answer of WRONG_STATUS) {
      api[write.write].mockResolvedValue(answer);
      const state = await write.action(
        IDLE,
        form({
          ...write.fields,
          ...(write.name === "resolution" ? { outcome: "replacement" } : {}),
          pendingReused: "true",
        }),
      );
      expect([answer.code, state]).toEqual([
        answer.code,
        expect.objectContaining({ pending: "keep" }),
      ]);
      if (write.name === "create" && state.status === "error") {
        expect(state.message).toContain(en.returnGuard.createUnconfirmed);
      }
    }
  });
});

/* the review's reproduction: two calls carry key K, the refused one answers while the other is still on its way */
describe("two simultaneous creates with one key", () => {
  it.each([
    ["first", 0],
    ["newer", 1],
  ])("keeps K when the %s start is refused on capacity", async (_name, refused) => {
    const storage = tab();
    const fingerprint = await createFingerprint(ORDER_ID, [
      { orderItemRef: LINE_A, quantity: 2, reasonCode: "damaged" },
    ]);
    const holds = await Promise.all([
      beginPending(storage, createScope, fingerprint),
      beginPending(storage, createScope, fingerprint),
    ]);
    const hold = holds[refused]!;
    if (hold.status !== "ready") throw new Error(hold.status);
    api.submitCreateReturn.mockResolvedValue(CAPACITY);
    const state = await actions.createReturnAction(
      IDLE,
      form({
        ...POSTED,
        ...CREATE_FIELDS,
        idempotencyKey: hold.key,
        pendingReused: String(hold.reused),
      }),
    );
    expect(settlePending(storage, createScope, hold, state)).toMatchObject({
      status: "kept",
      shared: true,
    });
    expect(await beginPending(storage, createScope, fingerprint)).toMatchObject({
      key: hold.key,
      reused: true,
    });
  });
});

/* -- fix round 2, G3: what staff are told about an attempt that is still open ------------------------------------ */

describe("a reused create, whatever it is answered", () => {
  const reused = (override: Record<string, string> = {}) =>
    actions.createReturnAction(
      IDLE,
      form({ ...POSTED, ...CREATE_FIELDS, pendingReused: "true", ...override }),
    );

  it("keeps the field errors of an input answer and adds the warning", async () => {
    expect(await reused({ [`quantity_${LINE_A}`]: "0" })).toMatchObject({
      kind: "input",
      message: `${en.formErrors.invalid} ${en.returnGuard.createUnconfirmed}`,
      fieldErrors: { [`quantity_${LINE_A}`]: en.formErrors.invalid },
    });
  });

  it("keeps the reason and field errors of a refusal and adds the warning", async () => {
    api.submitCreateReturn.mockResolvedValue(LINE_INVALID);
    expect(await reused()).toMatchObject({
      message: `${en.returnGuard.reasons.RETURN_LINE_INVALID} ${en.returnGuard.createUnconfirmed}`,
      fieldErrors: { "items.0.productRef": en.formErrors.invalid },
    });
  });

  it.each(["en", "ar"])("never says nothing changed (%s)", async (locale) => {
    next.locale = locale;
    const copy = (locale === "en" ? en : ar).returnGuard;
    for (const code of [...CONFLICTS, "RETURN_LINE_INVALID", "UPDATE_REQUIRED", undefined]) {
      api.submitCreateReturn.mockResolvedValue({ outcome: "conflict", message: "m", code });
      const state = await reused();
      if (state.status !== "error") throw new Error("expected an error");
      expect(state.message).toContain(copy.createUnconfirmed);
      expect(state.message).not.toMatch(NOTHING_CHANGED);
    }
    api.submitCreateReturn.mockResolvedValue({ outcome: "not_found" });
    const missing = await reused();
    expect(missing).toMatchObject({
      message: `${copy.reasons.notFound} ${copy.createUnconfirmed}`,
    });
  });
});

describe("a reused targeted write", () => {
  it("does not tell a stale retry that nothing changed", async () => {
    serveReturn({ version: 4 });
    const state = await actions.decideReturnAction(
      IDLE,
      form({ ...TARGET, approved: "true", pendingReused: "true" }),
    );
    expect(state).toMatchObject({
      kind: "blocked",
      message: `${en.returnGuard.reasons.staleVersion} ${en.returnGuard.attemptUnconfirmed}`,
    });
  });

  it.each(WRITES.filter((w) => w.name !== "create"))(
    "does not call a refused $name retry definitive",
    async (write) => {
      serveReturn(
        write.name === "accept decision"
          ? { status: "inspection_completed", items: [returnItemJson()] }
          : {},
      );
      api[write.write].mockResolvedValue({
        outcome: "conflict",
        message: "m",
        code: "BUSINESS_RULE",
      });
      const extra: Record<string, string> =
        write.name === "resolution" ? { outcome: "replacement" } : {};
      const state = await write.action(
        IDLE,
        form({ ...write.fields, ...extra, pendingReused: "true" }),
      );
      expect(state).toMatchObject({
        message: `${en.returnGuard.reasons.refused} ${en.returnGuard.attemptUnconfirmed}`,
      });
    },
  );

  it("leaves a first attempt's sentence alone", async () => {
    api.submitDecision.mockResolvedValue({ outcome: "conflict", message: "m" });
    expect(
      await actions.decideReturnAction(
        IDLE,
        form({ ...TARGET, approved: "true", pendingReused: "false" }),
      ),
    ).toMatchObject({ message: en.returnGuard.refused });
  });

  it("adds nothing to a check-Payments answer", async () => {
    serveReturn({
      status: "refund_requested",
      refundOutcome: "refund",
      refundAmountMinor: 500,
      refundCurrency: "EGP",
    });
    const refund = { ...TARGET, outcome: "refund", amountMinor: "500", currency: "EGP" };
    expect(
      await actions.resolveReturnAction(IDLE, form({ ...refund, pendingReused: "true" })),
    ).toMatchObject({ kind: "check_payments", message: en.returnGuard.refundCheckPayments });
  });
});

/* the action of a first submit cannot know a second one took up its key; the screen learns it from the slot */
describe("a refused first submit while a second one is still out", () => {
  it("is shown as open once settled, without the claim that nothing changed", async () => {
    const storage = tab();
    const holds = [
      await beginPending(storage, createScope, "f"),
      await beginPending(storage, createScope, "f"),
    ];
    const first = holds[0]!;
    if (first.status !== "ready") throw new Error(first.status);
    api.submitCreateReturn.mockResolvedValue(CAPACITY);
    const state = await actions.createReturnAction(
      IDLE,
      form({ ...POSTED, ...CREATE_FIELDS, idempotencyKey: first.key, pendingReused: "false" }),
    );
    expect(state).toMatchObject({ message: en.returnGuard.codes.RETURN_QUANTITY_EXCEEDED });
    const settled = settlePending(storage, createScope, first, state);
    expect(leftAttemptOpen(settled, state)).toBe(true);
    if (state.status !== "error") throw new Error("expected an error");
    expect(unconfirmedMessage("create", state.message, en.returnGuard)).toBe(
      `${en.returnGuard.reasons.RETURN_QUANTITY_EXCEEDED} ${en.returnGuard.createUnconfirmed}`,
    );
  });
});

/* -- T5 D4: a refusal says what is wrong, and never "highlighted fields" with none highlighted ------------------ */

const refused422 = (...fields: string[]) => ({
  outcome: "invalid",
  message: "Refund amount exceeds the refundable amount for this order",
  code: "VALIDATION",
  fields: fields.map((field) => ({
    field,
    message: "could not be verified against Payments/Orders",
  })),
});

describe("a refund the API refuses for its amount (T5 D4)", () => {
  const REFUND = { ...TARGET, outcome: "refund", amountMinor: "500", currency: "EGP" };
  const submit = (extra: Record<string, string> = {}) =>
    actions.resolveReturnAction(IDLE, form({ ...REFUND, ...extra }));
  beforeEach(() => {
    serveReturn({ status: "items_accepted" });
  });

  it.each([["en", en] as const, ["ar", ar] as const])(
    "says so in our words, naming neither cause (%s)",
    async (locale, copy) => {
      next.locale = locale;
      api.submitResolution.mockResolvedValue(refused422("amountMinor"));
      const state = await submit();
      expect(state).toMatchObject({
        message: copy.returnGuard.refundAmountRefused,
        fieldErrors: { amountMinor: copy.formErrors.invalid },
        kind: "refused",
        sent: true,
        pending: "clear_if_new",
      });
      expect(JSON.stringify(state)).not.toMatch(/exceeds|Payments\/Orders/);
    },
  );

  it("reads as written, in Egyptian Arabic for Arabic", () => {
    expect(en.returnGuard.refundAmountRefused).toBe(
      "This amount is more than can be refunded on this order now, or we couldn't confirm it. Check the order's payments, then enter another amount.",
    );
    expect(ar.returnGuard.refundAmountRefused).toBe(
      "المبلغ ده أكتر من اللي ينفع يترجّع على الطلب دلوقتي، أو ما قدرناش نتأكد منه. راجع مدفوعات الطلب واكتب مبلغ تاني.",
    );
  });

  it("keeps the earlier-attempt warning for a reused key", async () => {
    api.submitResolution.mockResolvedValue(refused422("amountMinor"));
    expect(await submit({ pendingReused: "true" })).toMatchObject({
      message: `${en.returnGuard.refundAmountRefused} ${en.returnGuard.attemptUnconfirmed}`,
    });
  });

  it.each([
    ["no field", []],
    ["another field", ["currency"]],
  ])("says the server refused a 422 that names %s, pointing at nothing", async (_n, fields) => {
    api.submitResolution.mockResolvedValue(refused422(...fields));
    expect(await submit()).toMatchObject({ message: en.returnGuard.refused, kind: "refused" });
    expect(await submit({ pendingReused: "true" })).toMatchObject({
      message: `${en.returnGuard.reasons.refused} ${en.returnGuard.attemptUnconfirmed}`,
    });
  });
});

describe("a 422 whose field the form cannot highlight (T5 D4)", () => {
  const OTHERS = [
    [
      "create",
      actions.createReturnAction,
      { ...POSTED, ...CREATE_FIELDS },
      {},
      "submitCreateReturn",
    ],
    ["decision", actions.decideReturnAction, { ...TARGET, approved: "true" }, {}, "submitDecision"],
    [
      "rma",
      actions.generateRmaAction,
      { ...TARGET, rmaNumber: "R-1" },
      { status: "approved" },
      "submitRma",
    ],
    ["mark received", actions.markReceivedAction, TARGET, {}, "submitMarkReceived"],
    [
      "inspection",
      actions.recordInspectionAction,
      { ...TARGET, itemRef: LINE_A, passed: "true", confirmedQuantity: "2" },
      {},
      "submitInspection",
    ],
    ["reject items", actions.rejectItemsAction, TARGET, {}, "submitRejectItems"],
    [
      "accept",
      actions.acceptDecisionAction,
      { ...TARGET, ...ACCEPT_FIELDS },
      {},
      "submitAcceptDecision",
    ],
    ["close", actions.advanceReturnAction, { ...TARGET, toStatus: "closed" }, {}, "submitClose"],
  ] as const;

  it.each(OTHERS)(
    "%s says the server refused it, pointing at nothing",
    async (_n, action, fields, stored, write) => {
      serveReturn(stored);
      api[write].mockResolvedValue(refused422("amountMinor"));
      expect(await action(IDLE, form(fields))).toMatchObject({
        message: en.returnGuard.refused,
        kind: "refused",
      });
      expect(await action(IDLE, form({ ...fields, pendingReused: "true" }))).toMatchObject({
        message: expect.stringMatching(`^${en.returnGuard.reasons.refused} `),
      });
    },
  );

  it("points at the RMA number, which its form does highlight", async () => {
    serveReturn({ status: "approved" });
    api.submitRma.mockResolvedValue(refused422("rmaNumber"));
    expect(
      await actions.generateRmaAction(IDLE, form({ ...TARGET, rmaNumber: "R-1" })),
    ).toMatchObject({
      message: en.formErrors.invalid,
      fieldErrors: { rmaNumber: en.formErrors.invalid },
    });
  });
});

/* -- T5 D5: a press is sent only under the account the page was opened with -------------------------------------- */

type AnyAction = (
  previous: typeof IDLE,
  data: FormData,
) => ReturnType<typeof actions.decideReturnAction>;
/** Whatever the module exports, so that a new action cannot be left out. */
const EXPORTED = Object.entries(actions) as unknown as [string, AnyAction][];
const PAGE_FORM = { ...TARGET, ...CREATE_FIELDS, ...ACCEPT_FIELDS, approved: "true" };

/** Every read and write of the return an action could make. */
function apiCalls(): number {
  return (
    api.fetchReturnsByOrder.mock.calls.length + orders.fetchOrder.mock.calls.length + writeCalls()
  );
}

const unsent = (message: string) => ({
  status: "error",
  message,
  fieldErrors: {},
  kind: "blocked",
  sent: false,
  pending: "keep",
});

it("finds every returns action to hold to the account check", () => {
  expect(EXPORTED.map(([name]) => name).length).toBeGreaterThanOrEqual(9);
  expect(EXPORTED.every(([, action]) => typeof action === "function")).toBe(true);
});

describe.each(EXPORTED)("%s is sent only under the page's account (T5 D5)", (_name, action) => {
  const post = (fields: Record<string, string> = PAGE_FORM) => action(IDLE, form(fields));

  it.each([
    ["another principal", { ...SESSION, principalId: "staff-2" }],
    ["the same principal in another tenant", { ...SESSION, tenantId: "tenant-2" }],
    ["a session that names no tenant", { ...SESSION, tenantId: undefined }],
  ])("refuses %s before anything is read or written", async (_n, session) => {
    auth.readSession.mockResolvedValue(session);
    const state = await post();
    expect(state).toMatchObject(unsent(en.returnGuard.accountChanged));
    expect(JSON.stringify(state)).not.toMatch(/staff-|tenant-/);
    expect(apiCalls()).toBe(0);
    expect(next.revalidatePath).not.toHaveBeenCalled();
  });

  it("asks to sign in when there is no session", async () => {
    auth.readSession.mockResolvedValue(null);
    expect(await post()).toMatchObject(unsent(en.formErrors.unauthorized));
    expect(apiCalls()).toBe(0);
  });

  it.each(["pageTenantId", "pagePrincipalId"])(
    "takes a form without %s for an old page",
    async (name) => {
      const { [name]: _dropped, ...fields }: Record<string, string> = PAGE_FORM;
      expect(await post(fields)).toMatchObject({
        message: en.returnGuard.reloadRequired,
        kind: "reload",
        sent: false,
        pending: "keep",
      });
      expect(apiCalls()).toBe(0);
    },
  );

  it("warns of the earlier attempt on a reused key, in Arabic too", async () => {
    auth.readSession.mockResolvedValue({ ...SESSION, principalId: "staff-2" });
    for (const [locale, copy] of [
      ["en", en],
      ["ar", ar],
    ] as const) {
      next.locale = locale;
      const state = await post({ ...PAGE_FORM, pendingReused: "true" });
      expect(state).toMatchObject({
        message: expect.stringContaining(copy.returnGuard.accountChanged),
      });
      expect(state).not.toMatchObject({ message: copy.returnGuard.accountChanged });
    }
  });
});

describe("the account check (T5 D5)", () => {
  it("reads as written, in Egyptian Arabic for Arabic", () => {
    expect(en.returnGuard.accountChanged).toBe(
      "The signed-in account changed since you opened this page, so nothing was sent. Reload the page.",
    );
    expect(ar.returnGuard.accountChanged).toBe(
      "الحساب المسجّل دخوله اتغيّر من ساعة ما فتحت الصفحة، فمفيش حاجة اتبعتت. حدّث الصفحة.",
    );
  });

  it.each(WRITES)(
    "still sends a $name after the same account's role changed: the API decides",
    async ({ action, fields, write }) => {
      serveReturn();
      auth.readSession.mockResolvedValue({ ...SESSION, roles: ["viewer"] });
      api[write].mockResolvedValue({ outcome: "forbidden" });
      expect(await action(IDLE, form(fields))).toMatchObject({ sent: true });
      expect(api[write]).toHaveBeenCalledTimes(1);
    },
  );
});

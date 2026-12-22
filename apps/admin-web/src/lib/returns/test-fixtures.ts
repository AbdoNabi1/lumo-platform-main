/**
 * Wave 3b-1b-3 — the returns shapes the web's tests share, written exactly as `apps/admin`'s
 * `returns-routes.ts` answers them. Test-only; no server imports.
 */
export const ORDER_ID = "00000000-0000-4000-8000-000000000001";
export const OTHER_ORDER_ID = "00000000-0000-4000-8000-000000000002";
export const LINE_A = "00000000-0000-4000-8000-00000000000a";
export const LINE_B = "00000000-0000-4000-8000-00000000000b";
export const RETURN_ID = "00000000-0000-4000-8000-00000000000c";
export const ITEM_1 = "00000000-0000-4000-8000-00000000000d";
export const ITEM_2 = "00000000-0000-4000-8000-00000000000e";
export const WAREHOUSE_ID = "00000000-0000-4000-8000-00000000000f";
export const OTHER_RETURN_ID = "00000000-0000-4000-8000-000000000003";

type Json = Record<string, unknown>;

export function returnItemJson(overrides: Json = {}): Json {
  return {
    orderItemRef: LINE_A,
    productRef: "product-a",
    variantRef: null,
    quantity: 2,
    reasonCode: "damaged",
    reasonNote: null,
    disposition: null,
    inspection: null,
    outcome: null,
    ...overrides,
  };
}

export function returnJson(overrides: Json = {}): Json {
  const status = (overrides["status"] as string | undefined) ?? "requested";
  return {
    id: RETURN_ID,
    orderRef: ORDER_ID,
    status,
    version: 3,
    createdAt: "2026-12-01T10:00:00.000Z",
    items: [returnItemJson()],
    inspectionReview: false,
    receipt: null,
    receiptEvidence: "not_applicable",
    rejection: null,
    rmaNumber: null,
    approved: null,
    approvalNote: null,
    refundOutcome: null,
    refundAmountMinor: null,
    refundCurrency: null,
    acceptDecision: null,
    ...(status === "inspection_completed" ? { acceptPreview: { unavailable: true } } : {}),
    ...overrides,
  };
}

export function returnListJson(overrides: Json = {}): Json {
  return {
    returnsUiVersion: "w3b1b3",
    orderRef: ORDER_ID,
    items: [returnJson()],
    returnable: [
      {
        orderItemRef: LINE_A,
        productRef: "product-a",
        variantRef: null,
        ordered: 2,
        committed: 2,
        available: 0,
        blocked: false,
      },
    ],
    blocked: null,
    unreadable: [],
    createRefusal: null,
    ...overrides,
  };
}

/** Lists that contradict themselves about which return is whose: none of them may prove anything. */
export const CONTRADICTORY_LISTS: readonly (readonly [string, Json])[] = [
  ["a return of another order", { items: [returnJson({ orderRef: OTHER_ORDER_ID })] }],
  ["a return with no order", { items: [returnJson({ orderRef: "" })] }],
  ["one id on two returns", { items: [returnJson(), returnJson({ id: RETURN_ID.toUpperCase() })] }],
  [
    "one id both readable and unreadable",
    { unreadable: [{ returnId: RETURN_ID.toUpperCase(), orderRef: ORDER_ID }] },
  ],
  [
    "one id unreadable twice",
    {
      unreadable: [
        { returnId: OTHER_RETURN_ID, orderRef: ORDER_ID },
        { returnId: OTHER_RETURN_ID, orderRef: ORDER_ID },
      ],
    },
  ],
];

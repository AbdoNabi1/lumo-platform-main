import type { ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  holdDigest,
  installStorage,
  ORDER,
  returnableLine,
  type FakeStorage,
} from "@/components/orders/returns/test-harness";
import {
  ITEM_1,
  LINE_A,
  LINE_B,
  ORDER_ID,
  returnItemJson,
  returnJson,
  returnListJson,
  WAREHOUSE_ID,
} from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/*
 * T4b-2 fix round 2, H1 — a first send needs an empty slot. A record that reaches the slot after the press (a page
 * returning to changed storage of the same tab) is not taken up, replaced or counted: nothing is sent and the saved
 * attempt is shown.
 */
const api = vi.hoisted(() => ({
  fetchReturnByOrder: vi.fn(),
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
const mocks = vi.hoisted(() => ({ fetchOrder: vi.fn(), readSession: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/api/returns", () => api);
vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) =>
    ["admin", "operator", "viewer"].find((role) => roles.includes(role)),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "en" }) }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: Page } = await import("./page");

const ops = en.returnOps;
const life = en.returnLifecycle;
const create = en.returnCreateForm;

type Json = Record<string, unknown>;
let storage: FakeStorage;
let world: Json;

const page = () => Page({ params: Promise.resolve({ orderId: ORDER_ID }) });
async function show() {
  const ui = await page();
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(ui);
  });
  return view;
}
const press = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};
const set = (element: HTMLElement, value: string) =>
  act(async () => {
    fireEvent.change(element, { target: { value } });
  });
const button = (name: string) => screen.getByRole("button", { name });
const dialog = () => screen.getByRole("dialog");
const inDialog = (name: string) => within(dialog()).getByRole("button", { name });
const panel = () => screen.queryByRole("region", { name: ops.recoveryTitle });
/** A send that was answered "unknown" has settled once the screen says so, in the words for it. */
const unanswered = async (said: string = en.returnGuard.unknownResult) =>
  expect((await screen.findAllByText(said, { exact: false })).length).toBeGreaterThan(0);
/** The confirm's own way out, whatever it calls it. */
const closeDialog = () =>
  press(
    within(dialog())
      .getAllByRole("button")
      .find((found) => [ops.cancel, life.rejectCancel].some((name) => found.textContent === name))!,
  );

const inspection = (passed: boolean) => ({
  state: "full",
  passed,
  note: null,
  confirmedQuantity: 2,
  actorId: "staff-2",
  at: "2026-12-02T10:00:00.000Z",
});
const inspected = (passed: boolean, more: Json = {}) =>
  returnListJson({
    items: [
      returnJson({
        status: "inspection_completed",
        approved: true,
        items: [returnItemJson({ inspection: inspection(passed) })],
        receipt: {
          kind: "manual",
          actorId: "staff-2",
          receivedAt: "2026-12-02T09:00:00.000Z",
          note: null,
        },
        receiptEvidence: "recorded",
        ...more,
      }),
    ],
    returnable: [returnableLine(LINE_A, 0), returnableLine(LINE_B, 0, 1)],
  });
const preview = {
  lines: [
    {
      orderItemRef: LINE_A,
      requestedQuantity: 2,
      candidates: [
        { itemId: ITEM_1, warehouseId: WAREHOUSE_ID, warehouseName: "Main", remaining: 5 },
      ],
      poolState: "eligible",
      shipmentPending: false,
      manualReturnRestock: {
        state: "known",
        quantity: 0,
        scope: "variant_since_first_shipment",
      },
    },
  ],
};

interface Operation {
  readonly name: string;
  readonly world: () => Json;
  readonly api: () => ReturnType<typeof vi.fn>;
  /** Which of the call's arguments is the key it posted. */
  readonly keyAt: number;
  /** Fills and opens what a first send is confirmed in. */
  readonly open: (value: string) => Promise<void>;
  /** The press that sends. */
  readonly confirmer: () => HTMLElement;
  readonly same: string;
  readonly other: string;
  /** The same attempt again, from a page that shows the saved one. */
  readonly again: () => Promise<void>;
  /** What this operation's panel must also say of the saved attempt, with the refusal still on screen. */
  readonly panelSays?: readonly string[];
}

const resolutionSubmit = () =>
  screen
    .getByLabelText(life.resolutionOutcomeLabel)
    .closest("form")!
    .querySelector<HTMLButtonElement>('button[type="submit"]')!;
const createSubmit = () =>
  screen
    .getByRole("group", { name: /^Mug/ })
    .closest("form")!
    .querySelector<HTMLButtonElement>('button[type="submit"]')!;
const mug = () => within(screen.getByRole("group", { name: /^Mug/ }));

async function openResolution(value: string) {
  await set(screen.getByLabelText(life.resolutionOutcomeLabel), "refund");
  await set(screen.getByLabelText(en.returnResolution.amountLabel), value);
  await press(resolutionSubmit());
}
async function openAccept(value: string) {
  const choice = screen
    .getAllByRole("group", { name: /^Mug/ })
    .map((group) => within(group).queryByLabelText(en.returnAccept.dispositionLabel))
    .find((found) => found !== null)!;
  await set(choice, value);
  await press(button(life.acceptItems));
}
async function openRejectReturn(value: string) {
  const form = button(life.approve).closest("form")!;
  await set(within(form).getByLabelText(life.decisionNoteLabel), value);
  await press(button(life.reject));
}
async function openRejectItems(value: string) {
  await press(button(life.rejectItems));
  await set(within(dialog()).getByLabelText(life.rejectNoteLabel), value);
}
async function fillCreate(value: string) {
  const box = mug().getByRole("checkbox") as HTMLInputElement;
  if (!box.checked) await press(box);
  await set(mug().getByLabelText(create.quantityLabel), value);
  await set(mug().getByLabelText(create.reasonCodeLabel), "damaged");
}

const OPERATIONS: Operation[] = [
  {
    name: "resolution",
    panelSays: [en.returnResolution.ifRefund],
    world: () =>
      returnListJson({
        items: [
          returnJson({
            status: "items_accepted",
            approved: true,
            items: [returnItemJson({ disposition: "discard" })],
          }),
        ],
        returnable: [returnableLine(LINE_A, 0), returnableLine(LINE_B, 0, 1)],
      }),
    api: () => api.submitResolution,
    keyAt: 2,
    open: openResolution,
    confirmer: () => inDialog(en.returnResolution.confirm),
    same: "12.50",
    other: "21.30",
    again: async () => {
      await openResolution("12.50");
      await press(inDialog(ops.sendAgain));
    },
  },
  {
    name: "accept",
    world: () => inspected(true, { acceptPreview: preview }),
    api: () => api.submitAcceptDecision,
    keyAt: 2,
    open: openAccept,
    confirmer: () => inDialog(life.acceptItems),
    same: "discard",
    other: "refurbish",
    again: async () => {
      await press(within(panel()!).getByRole("button", { name: ops.sendAgain }));
      await press(inDialog(ops.sendAgain));
    },
  },
  {
    name: "reject return",
    world: () => returnListJson({ items: [returnJson()] }),
    api: () => api.submitDecision,
    keyAt: 2,
    open: openRejectReturn,
    confirmer: () => inDialog(life.rejectReturnConfirm),
    same: "too late",
    other: "wrong item",
    again: async () => {
      await openRejectReturn("too late");
      await press(inDialog(life.rejectReturnConfirm));
    },
  },
  {
    name: "reject items",
    world: () => inspected(false),
    api: () => api.submitRejectItems,
    keyAt: 2,
    open: openRejectItems,
    confirmer: () => inDialog(life.rejectItems),
    same: "broken",
    other: "scratched",
    again: async () => {
      await openRejectItems("broken");
      await press(inDialog(life.rejectItems));
    },
  },
];

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("offline");
  });
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: world }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockResolvedValue({
    roles: ["admin"],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(OPERATIONS)("a record that arrives under a first $name", (operation) => {
  /** What an unanswered send of this value leaves in the slot; the slot is emptied again. */
  async function saved(value: string) {
    operation.api().mockResolvedValue({ outcome: "unknown" });
    const view = await show();
    await operation.open(value);
    await press(operation.confirmer());
    await unanswered();
    await digestsSettled();
    expect(operation.api()).toHaveBeenCalledTimes(1);
    expect(storage.data.size).toBe(1);
    // an answered "unknown" reads nothing again
    expect(mocks.refresh).not.toHaveBeenCalled();
    const [name, bytes] = [...storage.data.entries()][0]!;
    const key = operation.api().mock.calls[0]![operation.keyAt] as string;
    view.unmount();
    storage.data.clear();
    operation.api().mockClear();
    return { name, bytes, key };
  }

  /** A first press from an empty slot, with `bytes` put there before or during the digest. */
  async function arrive(name: string, bytes: string, when: "before" | "during") {
    await show();
    await operation.open(operation.same);
    const digest = when === "during" ? holdDigest() : null;
    if (digest === null) storage.data.set(name, bytes);
    const writes = vi.spyOn(storage, "setItem");
    const mints = vi.spyOn(globalThis.crypto, "randomUUID");
    await press(operation.confirmer());
    if (digest !== null) {
      await act(async () => digest.held);
      storage.data.set(name, bytes);
      await act(async () => digest.release());
    }
    return { writes, mints };
  }

  const RECORDS = [
    ["the same attempt", () => operation.same],
    ["another attempt", () => operation.other],
    ["a record that cannot be read", null],
  ] as const;
  const CASES = RECORDS.flatMap(([what, value]) => [
    [what, "before the press is confirmed", value, "before"] as const,
    [what, "while the digest runs", value, "during"] as const,
  ]);

  it.each(CASES)("leaves %s alone when it arrives %s", async (_w, _n, value, when) => {
    world = operation.world();
    const record = await saved(value === null ? operation.same : value());
    const bytes = value === null ? "{garbled" : record.bytes;
    const { writes, mints } = await arrive(record.name, bytes, when);
    expect((await screen.findAllByText(ops.movedNotSent)).length).toBeGreaterThan(0);
    await digestsSettled();
    expect([...storage.data.entries()]).toEqual([[record.name, bytes]]);
    expect(writes).not.toHaveBeenCalled();
    expect(mints).not.toHaveBeenCalled();
    expect(operation.api()).not.toHaveBeenCalled();
    // that confirm is over: sending anything takes a new press
    expect(operation.confirmer()).toBeDisabled();
    await press(operation.confirmer());
    await digestsSettled();
    expect(operation.api()).not.toHaveBeenCalled();
    await closeDialog();
    expect(panel()).toBeInTheDocument();
    // the refusal says nothing of what the saved attempt was: the panel still does, without Dismiss
    expect(screen.getByRole("alert")).toHaveTextContent(ops.movedNotSent);
    for (const line of operation.panelSays ?? []) expect(panel()).toHaveTextContent(line);
  });

  it("then sends the saved attempt under its own key, on a new press", async () => {
    world = operation.world();
    const record = await saved(operation.same);
    await arrive(record.name, record.bytes, "before");
    expect((await screen.findAllByText(ops.movedNotSent)).length).toBeGreaterThan(0);
    await closeDialog();
    await operation.again();
    await unanswered(en.returnGuard.attemptUnconfirmed);
    await digestsSettled();
    expect(operation.api()).toHaveBeenCalledTimes(1);
    expect(operation.api().mock.calls[0]![operation.keyAt]).toBe(record.key);
  });
});

/**
 * A create keeps taking up its own attempt under its key when it arrives unseen (page.test, "two owners overlapping on
 * one create"): the server replays it. Another intent and a record that cannot be read stop it, as before.
 */
describe("a record that arrives under a create", () => {
  const offered = () =>
    returnListJson({
      items: [],
      returnable: [returnableLine(LINE_A, 2), returnableLine(LINE_B, 0, 1)],
    });
  const creates = () => api.submitCreateReturn.mock.calls as [unknown, string][];

  async function saved(quantity: string) {
    world = offered();
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    const view = await show();
    await fillCreate(quantity);
    await press(createSubmit());
    await unanswered();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect(storage.data.size).toBe(1);
    expect(mocks.refresh).not.toHaveBeenCalled();
    const [name, bytes] = [...storage.data.entries()][0]!;
    const key = creates()[0]![1];
    view.unmount();
    storage.data.clear();
    api.submitCreateReturn.mockClear();
    return { name, bytes, key };
  }

  async function arrive(name: string, bytes: string, when: "before" | "during") {
    await show();
    await fillCreate("1");
    const digest = when === "during" ? holdDigest() : null;
    if (digest === null) storage.data.set(name, bytes);
    const mints = vi.spyOn(globalThis.crypto, "randomUUID");
    await press(createSubmit());
    if (digest !== null) {
      await act(async () => digest.held);
      storage.data.set(name, bytes);
      await act(async () => digest.release());
    }
    return mints;
  }

  it.each([
    ["another attempt", "before the press", ops.mismatch, "before"],
    ["another attempt", "while the digest runs", ops.mismatch, "during"],
    ["an unreadable record", "before the press", ops.unreadable, "before"],
    ["an unreadable record", "while the digest runs", ops.unreadable, "during"],
  ] as const)("leaves %s alone when it arrives %s", async (what, _n, said, when) => {
    const record = await saved("2");
    const bytes = what === "another attempt" ? record.bytes : "{garbled";
    const mints = await arrive(record.name, bytes, when);
    expect((await screen.findAllByText(said)).length).toBeGreaterThan(0);
    await digestsSettled();
    expect([...storage.data.entries()]).toEqual([[record.name, bytes]]);
    expect(mints).not.toHaveBeenCalled();
    expect(creates()).toHaveLength(0);
  });

  it("takes up the same attempt under its own key", async () => {
    const record = await saved("1");
    const mints = await arrive(record.name, record.bytes, "before");
    await unanswered(en.returnGuard.createUnconfirmed);
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect(creates()[0]![1]).toBe(record.key);
    expect(mints).not.toHaveBeenCalled();
  });
});

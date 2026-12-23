import type { ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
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
 * T5 D5 — a press is sent only under the account the page was opened with. The page is read as staff-1; then another
 * tab's sign-in changes the session under it, and only the action sees that.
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
const guard = en.returnGuard;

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
const inDialog = (name: string) => within(screen.getByRole("dialog")).getByRole("button", { name });
const TITLES = new RegExp(`^(${ops.recoveryTitle}|${ops.deniedTitle})`);
/** The saved attempt's panel, under either of its titles. */
const panel = () => screen.queryByRole("region", { name: TITLES });

const signedIn = (principalId: string | null, roles: readonly string[] = ["admin"]) =>
  mocks.readSession.mockResolvedValue(
    principalId === null ? null : { roles, tenantId: "tenant-1", principalId },
  );
/** A send has settled once the screen says what it was answered. */
const answered = async (said: string) =>
  expect((await screen.findAllByText(said, { exact: false })).length).toBeGreaterThan(0);

const accepted = () =>
  returnListJson({
    items: [
      returnJson({
        status: "items_accepted",
        approved: true,
        items: [returnItemJson({ disposition: "discard" })],
      }),
    ],
    returnable: [returnableLine(LINE_A, 0), returnableLine(LINE_B, 0, 1)],
  });
const inspected = () =>
  returnListJson({
    items: [
      returnJson({
        status: "inspection_completed",
        approved: true,
        items: [
          returnItemJson({
            inspection: {
              state: "full",
              passed: true,
              note: null,
              confirmedQuantity: 2,
              actorId: "staff-2",
              at: "2026-12-02T10:00:00.000Z",
            },
          }),
        ],
        receipt: {
          kind: "manual",
          actorId: "staff-2",
          receivedAt: "2026-12-02T09:00:00.000Z",
          note: null,
        },
        receiptEvidence: "recorded",
        acceptPreview: {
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
        },
      }),
    ],
    returnable: [returnableLine(LINE_A, 0), returnableLine(LINE_B, 0, 1)],
  });
const offered = () =>
  returnListJson({
    items: [],
    returnable: [returnableLine(LINE_A, 2), returnableLine(LINE_B, 0, 1)],
  });

interface Operation {
  readonly name: string;
  readonly world: () => Json;
  readonly api: () => ReturnType<typeof vi.fn>;
  /** Fills the form and opens what confirms it. */
  readonly open: () => Promise<void>;
  /** The press that sends. */
  readonly confirmer: () => HTMLElement;
  /** Opens a saved attempt again. */
  readonly reopen: () => Promise<void>;
  readonly resend: () => HTMLElement;
  /** What the reused key adds. */
  readonly earlier: string;
}

async function openResolution() {
  await set(screen.getByLabelText(life.resolutionOutcomeLabel), "replacement");
  await press(
    screen
      .getByLabelText(life.resolutionOutcomeLabel)
      .closest("form")!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!,
  );
}
const mug = () => within(screen.getByRole("group", { name: /^Mug/ }));
const createSubmit = () =>
  screen
    .getByRole("group", { name: /^Mug/ })
    .closest("form")!
    .querySelector<HTMLButtonElement>('button[type="submit"]')!;
async function fillCreate() {
  const box = mug().getByRole("checkbox") as HTMLInputElement;
  if (!box.checked) await press(box);
  await set(mug().getByLabelText(en.returnCreateForm.quantityLabel), "1");
  await set(mug().getByLabelText(en.returnCreateForm.reasonCodeLabel), "damaged");
}

const OPERATIONS: Operation[] = [
  {
    name: "resolution",
    world: accepted,
    api: () => api.submitResolution,
    open: openResolution,
    confirmer: () => inDialog(en.returnResolution.confirm),
    reopen: openResolution,
    resend: () => inDialog(ops.sendAgain),
    earlier: guard.attemptUnconfirmed,
  },
  {
    name: "accept",
    world: inspected,
    api: () => api.submitAcceptDecision,
    open: async () => {
      const choice = screen
        .getAllByRole("group", { name: /^Mug/ })
        .map((group) => within(group).queryByLabelText(en.returnAccept.dispositionLabel))
        .find((found) => found !== null)!;
      await set(choice, "discard");
      await press(button(life.acceptItems));
    },
    confirmer: () => inDialog(life.acceptItems),
    reopen: () => press(within(panel()!).getByRole("button", { name: ops.sendAgain })),
    resend: () => inDialog(ops.sendAgain),
    earlier: guard.attemptUnconfirmed,
  },
  {
    name: "create",
    world: offered,
    api: () => api.submitCreateReturn,
    open: fillCreate,
    confirmer: createSubmit,
    reopen: fillCreate,
    resend: createSubmit,
    earlier: guard.createUnconfirmed,
  },
];

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: world }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  signedIn("staff-1");
});
afterEach(() => {
  vi.restoreAllMocks();
});

const SWITCHES = [
  ["another account", "staff-2", guard.accountChanged],
  ["no session", null, en.formErrors.unauthorized],
] as const;

describe.each(OPERATIONS)("an open $name under a session that changed", (operation) => {
  it.each(SWITCHES)("sends nothing under %s and gives a fresh slot back", async (_n, who, said) => {
    world = operation.world();
    await show();
    await operation.open();
    signedIn(who);
    const reads = api.fetchReturnsByOrder.mock.calls.length;
    await press(operation.confirmer());
    await answered(said);
    await digestsSettled();
    expect(operation.api()).not.toHaveBeenCalled();
    expect(api.fetchReturnsByOrder.mock.calls).toHaveLength(reads);
    expect(storage.data.size).toBe(0);
    expect(panel()).toBeNull();
  });

  it.each([
    ["an unanswered attempt", { outcome: "unknown" }, guard.unknownResult],
    // the record then carries the denial, which taking it up again takes off
    ["a denied attempt", { outcome: "forbidden" }, en.formErrors.forbidden],
  ])("leaves the bytes of %s as they were", async (_n, first, saidFirst) => {
    world = operation.world();
    operation.api().mockResolvedValue(first);
    const view = await show();
    await operation.open();
    await press(operation.confirmer());
    await answered(saidFirst);
    const kept = [...storage.data.entries()];
    expect(kept).toHaveLength(1);
    view.unmount();
    operation.api().mockClear();

    await show();
    await screen.findByRole("region", { name: TITLES });
    await operation.reopen();
    signedIn("staff-2");
    await press(operation.resend());
    await answered(guard.accountChanged);
    await answered(operation.earlier);
    await digestsSettled();
    expect(operation.api()).not.toHaveBeenCalled();
    expect([...storage.data.entries()]).toEqual(kept);
  });

  it("is still sent after the same account's role changed: the API decides", async () => {
    world = operation.world();
    operation.api().mockResolvedValue({ outcome: "forbidden" });
    await show();
    await operation.open();
    signedIn("staff-1", ["viewer"]);
    await press(operation.confirmer());
    await answered(en.formErrors.forbidden);
    await digestsSettled();
    expect(operation.api()).toHaveBeenCalledTimes(1);
  });
});

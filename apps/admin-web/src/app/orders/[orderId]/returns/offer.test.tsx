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
import { LINE_A, LINE_B, ORDER_ID, returnListJson } from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/*
 * T4b-1 fix round 2, R3 — a fresh create is checked against what the latest read still offers, before the slot is
 * taken and again before the post. An exact reuse is a replay and is not.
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

const copy = en.returnCreateForm;
const ops = en.returnOps;

let storage: FakeStorage;
let returnable: ReturnType<typeof returnableLine>[];
let createRefusal: string | null;

/** Two of the mug and one plate can be returned. */
const offered = () => [returnableLine(LINE_A, 2), returnableLine(LINE_B, 1, 1)];
const list = () => returnListJson({ items: [], returnable, createRefusal });
const page = () => Page({ params: Promise.resolve({ orderId: ORDER_ID }) });

async function show() {
  const ui = await page();
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(ui);
  });
  return view;
}

const mug = () => within(screen.getByRole("group", { name: /^Mug/ }));
const createSubmit = () =>
  screen
    .getByRole("group", { name: /^Mug/ })
    .closest("form")!
    .querySelector<HTMLButtonElement>('button[type="submit"]')!;

/** Both mugs. */
function fill() {
  const box = mug().getByRole("checkbox") as HTMLInputElement;
  if (!box.checked) fireEvent.click(box);
  fireEvent.change(mug().getByLabelText(copy.quantityLabel), { target: { value: "2" } });
  fireEvent.change(mug().getByLabelText(copy.reasonCodeLabel), { target: { value: "damaged" } });
}

const creates = () => api.submitCreateReturn.mock.calls as [unknown, string][];

const CHANGES: [string, () => void][] = [
  [
    "nothing is left of the line",
    () => void (returnable = [returnableLine(LINE_A, 0), returnableLine(LINE_B, 1, 1)]),
  ],
  [
    "less is left than was asked",
    () => void (returnable = [returnableLine(LINE_A, 1), returnableLine(LINE_B, 1, 1)]),
  ],
  [
    "the line is blocked",
    () => void (returnable = [returnableLine(LINE_A, 2, 2, true), returnableLine(LINE_B, 1, 1)]),
  ],
  ["the line is no longer listed", () => void (returnable = [returnableLine(LINE_B, 1, 1)])],
  ["the order takes no new return", () => void (createRefusal = "RETURN_ORDER_NOT_SHIPPED")],
];

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  returnable = offered();
  createRefusal = null;
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: list() }));
  api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockResolvedValue({
    roles: ["operator"],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Presses with the digest held, applies the change to the page, then lets the press go on. */
async function pressAndChangeDuringDigest(change: () => void) {
  const view = await show();
  fill();
  const digest = holdDigest();
  await act(async () => {
    fireEvent.click(createSubmit());
  });
  await act(async () => digest.held);
  change();
  const refreshed = await page();
  await act(async () => view.rerender(refreshed));
  const writes = vi.spyOn(storage, "setItem");
  await act(async () => digest.release());
  return writes;
}

/** Applies the change to the page in the instant after the slot has been written. */
async function pressAndChangeAtTake(change: () => void) {
  const view = await show();
  fill();
  const before = returnable;
  change();
  const changed = await page();
  returnable = before;
  createRefusal = null;
  const setItem = storage.setItem;
  let once = false;
  storage.setItem = (name, value) => {
    setItem(name, value);
    if (once) return;
    once = true;
    act(() => view.rerender(changed));
  };
  // not inside an act: the take happens after the digest, and the waits must see it as it lands
  fireEvent.click(createSubmit());
}

describe("a fresh create asks for what is still offered (R3)", () => {
  it.each(CHANGES)("takes nothing when %s during the digest", async (_n, change) => {
    const writes = await pressAndChangeDuringDigest(change);
    expect(await screen.findByText(ops.factsChanged)).toBeInTheDocument();
    await digestsSettled();
    expect(writes).not.toHaveBeenCalled();
    expect(creates()).toHaveLength(0);
    expect(storage.data.size).toBe(0);
  });

  it.each(CHANGES)(
    "posts nothing and gives the slot back when %s at the take",
    async (_n, change) => {
      await pressAndChangeAtTake(change);
      expect(await screen.findByText(ops.factsChanged)).toBeInTheDocument();
      await digestsSettled();
      expect(creates()).toHaveLength(0);
      expect(storage.data.size).toBe(0);
    },
  );

  it("still sends when only a line that was not chosen changes", async () => {
    await pressAndChangeDuringDigest(
      () => void (returnable = [returnableLine(LINE_A, 2), returnableLine(LINE_B, 0, 1)]),
    );
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect(screen.queryByText(ops.factsChanged)).toBeNull();
  });
});

describe("an exact reuse replays whatever is left (R3)", () => {
  async function lose() {
    const view = await show();
    fill();
    await act(async () => {
      fireEvent.click(createSubmit());
    });
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    view.unmount();
    return creates()[0]![1];
  }
  const taken = () => void (returnable = [returnableLine(LINE_A, 0), returnableLine(LINE_B, 1, 1)]);

  it("when the capacity goes during the digest", async () => {
    const key = await lose();
    await pressAndChangeDuringDigest(taken);
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]).toEqual([creates()[0]![0], key]);
  });

  it("when the capacity goes at the take", async () => {
    const key = await lose();
    await pressAndChangeAtTake(taken);
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).toBe(key);
    expect(screen.queryByText(ops.factsChanged)).toBeNull();
  });
});

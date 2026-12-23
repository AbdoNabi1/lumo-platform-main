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
  LINE_A,
  LINE_B,
  ORDER_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
} from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/*
 * T4b-1 fix round 2 — what the screen believes about the slot. Only a read that succeeded ends recovery; an abandoned
 * reuse is read again; a discard takes only the exact text it showed; a proven key still in the slot starts nothing.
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
const life = en.returnLifecycle;
const ops = en.returnOps;
const guard = en.returnGuard;

type Json = Record<string, unknown>;
let storage: FakeStorage;
let items: Json[];
let role: string;

const list = () =>
  returnListJson({
    items,
    returnable: [returnableLine(LINE_A, 2), returnableLine(LINE_B, 0, 1)],
  });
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
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const panel = () => screen.getByRole("region", { name: ops.recoveryTitle });
const noPanel = () => screen.queryByRole("region", { name: ops.recoveryTitle });
const slot = () => [...storage.data.keys()][0]!;
const text = () => [...storage.data.values()][0]!;
const record = () => JSON.parse(text()) as Record<string, unknown>;

const mug = () => within(screen.getByRole("group", { name: /^Mug/ }));
const createSubmit = () =>
  screen
    .getByRole("group", { name: /^Mug/ })
    .closest("form")!
    .querySelector<HTMLButtonElement>('button[type="submit"]')!;

function fill(note = "chipped") {
  const box = mug().getByRole("checkbox") as HTMLInputElement;
  if (!box.checked) fireEvent.click(box);
  fireEvent.change(mug().getByLabelText(copy.quantityLabel), { target: { value: "1" } });
  fireEvent.change(mug().getByLabelText(copy.reasonCodeLabel), { target: { value: "damaged" } });
  fireEvent.change(mug().getByLabelText(copy.reasonNoteLabel), { target: { value: note } });
}

const creates = () => api.submitCreateReturn.mock.calls as [unknown, string][];
const decisions = () => api.submitDecision.mock.calls as [string, unknown, string][];

/** A create whose reply never came back, the page opened again and the same values entered. Returns its key. */
async function recoverCreate() {
  api.submitCreateReturn.mockResolvedValueOnce({ outcome: "unknown" });
  const first = await show();
  fill();
  await press(createSubmit());
  expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
  first.unmount();
  const view = await show();
  fill();
  api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
  return { view, key: creates()[0]![1] };
}

/** Every read of the slot from now on fails, except the first `good`. Returns the way back. */
function failReadsAfter(good: number) {
  const getItem = storage.getItem;
  let reads = 0;
  storage.getItem = (name) => {
    reads += 1;
    if (reads > good) throw new Error("storage refused");
    return getItem(name);
  };
  return () => void (storage.getItem = getItem);
}

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  items = [];
  role = "operator";
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: list() }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockImplementation(async () => ({
    roles: [role],
    tenantId: "tenant-1",
    principalId: "staff-1",
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("only a read that succeeded ends recovery (R1)", () => {
  /** Another start takes the record up, and the read that reconciles the refused press fails. */
  async function movedAndUnreadable() {
    const recovered = await recoverCreate();
    storage.setItem(slot(), JSON.stringify({ ...record(), starts: 2 }));
    // the take reads the slot twice; the third read is the reconciliation
    const restore = failReadsAfter(2);
    await press(createSubmit());
    expect(await screen.findByText(ops.movedNotSent)).toBeInTheDocument();
    restore();
    return recovered;
  }

  it("keeps the panel and the reuse-only press, and says the storage failed", async () => {
    await movedAndUnreadable();
    expect(panel()).toBeInTheDocument();
    expect(screen.getByText(ops.storage)).toBeInTheDocument();
    expect(screen.queryByText(ops.settledElsewhere)).toBeNull();
    expect(createSubmit()).toHaveTextContent(ops.sendAgain);
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });

  it("sends the same key once the slot has been read again", async () => {
    const { key } = await movedAndUnreadable();
    await press(within(panel()).getByRole("button", { name: ops.checkAgain }));
    fill();
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).toBe(key);
  });

  it("warns about a replaced record instead of adopting it", async () => {
    await movedAndUnreadable();
    storage.setItem(slot(), JSON.stringify({ ...record(), key: "other-key" }));
    await press(createSubmit());
    expect(await screen.findByText(ops.movedNotSent)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });

  it("does not start afresh by itself when the record has since gone", async () => {
    await movedAndUnreadable();
    storage.clear();
    await press(createSubmit());
    expect(await screen.findByText(ops.settledElsewhere)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect(storage.data.size).toBe(0);
  });

  it("keeps a decision's recovery too, so the other verdict cannot take a new key", async () => {
    items = [returnJson()];
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    const first = await show();
    await press(button(life.approve));
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    first.unmount();
    await show();
    storage.setItem(slot(), JSON.stringify({ ...record(), starts: 2 }));
    const restore = failReadsAfter(2);
    await press(button(life.approve));
    expect(await screen.findByText(ops.movedNotSent)).toBeInTheDocument();
    restore();
    expect(panel()).toBeInTheDocument();
    await press(button(life.reject));
    const dialog = () => screen.getByRole("dialog", { name: life.rejectReturnTitle });
    const inDialog = (name: string) => within(dialog()).getByRole("button", { name });
    // the count this screen holds is old: warned first, and only then compared
    await press(inDialog(life.rejectReturnConfirm));
    expect(await within(dialog()).findByText(ops.movedNotSent)).toBeInTheDocument();
    // what was confirmed is not what is saved now: that confirm sends nothing more, and a new press asks again
    expect(inDialog(life.rejectReturnConfirm)).toBeDisabled();
    await press(inDialog(ops.cancel));
    await press(button(life.reject));
    await press(inDialog(life.rejectReturnConfirm));
    expect(await within(dialog()).findByText(ops.mismatch)).toBeInTheDocument();
    await digestsSettled();
    expect(decisions()).toHaveLength(1);
  });

  it.each([
    ["Check again", () => press(within(panel()).getByRole("button", { name: ops.checkAgain }))],
    ["Start over", () => press(button(ops.startOver))],
  ])("%s on an unreadable slot claims nothing", async (_n, act_) => {
    await recoverCreate();
    storage.failing.add("getItem");
    await act_();
    expect(panel()).toBeInTheDocument();
    expect(screen.getByText(ops.storage)).toBeInTheDocument();
    expect(screen.queryByText(ops.settledElsewhere)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("an abandoned reuse is read again, so the first retry goes out under its key (M1)", () => {
  function throwBeforeSend(also: () => void = () => undefined) {
    vi.spyOn(FormData.prototype, "set").mockImplementationOnce(() => {
      also();
      throw new Error("no form data");
    });
  }

  it("after something throws between the take and the send", async () => {
    const { key } = await recoverCreate();
    throwBeforeSend();
    await press(createSubmit());
    expect(await screen.findByText(ops.notSent)).toBeInTheDocument();
    expect(record()["starts"]).toBe(2);
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).toBe(key);
    expect(screen.queryByText(ops.movedNotSent)).toBeNull();
  });

  it("after the facts change as the slot is taken", async () => {
    items = [returnJson()];
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    const first = await show();
    await press(button(life.approve));
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    first.unmount();
    const view = await show();
    role = "viewer";
    const lowered = await page();
    role = "operator";
    const restored = await page();
    const setItem = storage.setItem;
    let once = false;
    storage.setItem = (name, value) => {
      setItem(name, value);
      if (once) return;
      once = true;
      act(() => view.rerender(lowered));
    };
    // not inside an act: the take happens after the digest, and the wait below must see it as it lands
    fireEvent.click(button(life.approve));
    expect(await screen.findByText(ops.factsChanged)).toBeInTheDocument();
    await digestsSettled();
    expect(decisions()).toHaveLength(1);
    await act(async () => view.rerender(restored));
    await press(button(life.approve));
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(decisions()).toHaveLength(2);
    expect(decisions()[1]![2]).toBe(decisions()[0]![2]);
  });

  it("keeps the hold, says the storage failed, and sends the key after Check again", async () => {
    const { key } = await recoverCreate();
    throwBeforeSend(() => storage.failing.add("getItem"));
    await press(createSubmit());
    expect(await screen.findByText(ops.notSent)).toBeInTheDocument();
    expect(screen.getByText(ops.storage)).toBeInTheDocument();
    expect(panel()).toBeInTheDocument();
    storage.failing.clear();
    await press(within(panel()).getByRole("button", { name: ops.checkAgain }));
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).toBe(key);
  });
});

describe("a discard takes only the exact text it showed (R2)", () => {
  async function openDiscard() {
    await recoverCreate();
    await press(button(ops.startOver));
    return screen.findByRole("dialog", { name: ops.startOverTitle });
  }
  const confirm = (dialog: HTMLElement) =>
    press(within(dialog).getByRole("button", { name: ops.startOver }));
  const scopeOf = () => record()["scope"] as Record<string, unknown>;

  it.each([
    ["its scope is gone", () => ({ scope: null })],
    ["its scope is another tenant's", () => ({ scope: { ...scopeOf(), tenantId: "tenant-9" } })],
    ["its version is not a count", () => ({ expectedVersion: -1 })],
  ])("asks again when %s, with the same key, starts and intent", async (_n, change) => {
    const dialog = await openDiscard();
    const changed = JSON.stringify({ ...record(), ...change() });
    storage.setItem(slot(), changed);
    const removals = vi.spyOn(storage, "removeItem");
    await confirm(dialog);
    expect(within(dialog).getByText(ops.changed)).toBeInTheDocument();
    await digestsSettled();
    expect(removals).not.toHaveBeenCalled();
    expect(text()).toBe(changed);
    await confirm(dialog);
    await digestsSettled();
    expect(storage.data.size).toBe(0);
  });

  it("never renders the saved text", async () => {
    await recoverCreate();
    storage.setItem(slot(), "secret-slot-text");
    await press(button(ops.startOver));
    await screen.findByRole("dialog", { name: ops.startOverTitle });
    expect(document.body.innerHTML).not.toContain("secret-slot-text");
  });
});

describe("a proven key still in the slot starts nothing (proven cleanup)", () => {
  async function proveWith(method: "removeItem" | "getItem") {
    api.submitCreateReturn.mockImplementationOnce(async () => {
      storage.failing.add(method);
      const line = returnItemJson({ quantity: 1, reasonCode: "damaged", reasonNote: null });
      items = [returnJson({ items: [line] })];
      return { outcome: "ok", data: { returnId: RETURN_ID, status: "requested", replay: false } };
    });
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await show();
    fill("");
    await press(createSubmit());
    expect(await screen.findByText(copy.opened)).toBeInTheDocument();
    return creates()[0]![1];
  }
  const held = () => screen.getByRole("region", { name: ops.provenTitle });
  const checkAgain = () => press(within(held()).getByRole("button", { name: ops.checkAgain }));

  it.each(["removeItem", "getItem"] as const)(
    "offers no start while %s fails, and Check again only clears it",
    async (method) => {
      await proveWith(method);
      expect(screen.getByText(ops.storageAfter)).toBeInTheDocument();
      expect(noPanel()).toBeNull();
      fill();
      expect(createSubmit()).toBeDisabled();
      fireEvent.submit(createSubmit().closest("form")!);
      await checkAgain();
      expect(held()).toBeInTheDocument();
      await digestsSettled();
      expect(creates()).toHaveLength(1);
      storage.failing.clear();
      await checkAgain();
      expect(screen.queryByRole("region", { name: ops.provenTitle })).toBeNull();
      await digestsSettled();
      expect(storage.data.size).toBe(0);
      expect(creates()).toHaveLength(1);
      expect(screen.getByText(copy.opened)).toBeInTheDocument();
    },
  );

  it("then sends a new return under a new key", async () => {
    const key = await proveWith("removeItem");
    storage.failing.clear();
    await checkAgain();
    fill();
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).not.toBe(key);
  });

  it("is still held after the success is dismissed", async () => {
    await proveWith("removeItem");
    await press(button(ops.dismiss));
    expect(held()).toBeInTheDocument();
    fill();
    expect(createSubmit()).toBeDisabled();
  });

  it("treats another key in the slot as an ordinary unsettled attempt", async () => {
    await proveWith("removeItem");
    storage.failing.clear();
    const other = JSON.stringify({ ...record(), key: "another-key" });
    storage.setItem(slot(), other);
    await checkAgain();
    expect(panel()).toBeInTheDocument();
    expect(text()).toBe(other);
  });
});

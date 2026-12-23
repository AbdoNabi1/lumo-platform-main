import type { ReactNode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  holdDigest,
  installStorage,
  onlyRecord,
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
 * T4b-1 fix round 1 — an unsettled attempt on the real returns page: one way to send again, reuse-only; what a record
 * says about its attempt; and what happens when the storage or the browser fails on the way. Every interleaving is
 * forced (the digest is held or the slot changed), never timed.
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
/** A sole plain denial keeps its key under a neutral title. */
const deniedPanel = () => screen.getByRole("region", { name: ops.deniedTitle });
const panelButtons = () =>
  within(panel())
    .getAllByRole("button")
    .map((b) => b.textContent);
const slot = () => [...storage.data.keys()][0]!;
const record = () => JSON.parse([...storage.data.values()][0]!) as Record<string, unknown>;

const mug = () => within(screen.getByRole("group", { name: /^Mug/ }));
const createSubmit = () =>
  screen
    .getByRole("group", { name: /^Mug/ })
    .closest("form")!
    .querySelector<HTMLButtonElement>('button[type="submit"]')!;

function fill(note = "") {
  const box = mug().getByRole("checkbox") as HTMLInputElement;
  if (!box.checked) fireEvent.click(box);
  fireEvent.change(mug().getByLabelText(copy.quantityLabel), { target: { value: "1" } });
  fireEvent.change(mug().getByLabelText(copy.reasonCodeLabel), { target: { value: "damaged" } });
  fireEvent.change(mug().getByLabelText(copy.reasonNoteLabel), { target: { value: note } });
}

const creates = () => api.submitCreateReturn.mock.calls as [unknown, string][];
const decisions = () => api.submitDecision.mock.calls as [string, { approved: boolean }, string][];

/** A create whose reply never came back, then the page opened again. Returns its key. */
async function loseCreate(note = "chipped"): Promise<string> {
  api.submitCreateReturn.mockResolvedValueOnce({ outcome: "unknown" });
  const view = await show();
  fill(note);
  await press(createSubmit());
  expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
  view.unmount();
  return creates()[0]![1];
}

async function loseDecision(): Promise<string> {
  items = [returnJson()];
  api.submitDecision.mockResolvedValueOnce({ outcome: "unknown" });
  const view = await show();
  await press(button(life.approve));
  expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
  view.unmount();
  return decisions()[0]![2];
}

/** Rejecting asks first: confirm it, then leave the dialog (the request is not the dialog's). */
async function rejectReturn(scope: typeof screen) {
  await press(scope.getByRole("button", { name: life.reject }));
  const dialog = screen.getByRole("dialog", { name: life.rejectReturnTitle });
  await press(within(dialog).getByRole("button", { name: life.rejectReturnConfirm }));
  await press(within(dialog).getByRole("button", { name: ops.cancel }));
}

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  items = [];
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: list() }));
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

describe("sending an unsettled attempt again only ever reuses its key (blocker 1)", () => {
  /** Holds the digest of the press, lets `change` touch the slot, then lets the press go on. */
  async function pressThrough(change: () => void) {
    await loseCreate();
    await show();
    fill("chipped");
    const digest = holdDigest();
    await press(createSubmit());
    await act(async () => digest.held);
    change();
    await act(async () => digest.release());
  }

  it("sends nothing and saves nothing when the record is settled during the digest", async () => {
    await pressThrough(() => storage.clear());
    expect(await screen.findByText(ops.settledElsewhere)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect(storage.data.size).toBe(0);
    expect(noPanel()).toBeNull();
  });

  it.each([
    ["replaced by another key with the same intent", { key: "other-key" }],
    ["taken up again elsewhere", { starts: 5 }],
  ])("sends nothing and overwrites nothing when the record is %s", async (_n, change) => {
    let changed = "";
    await pressThrough(() => {
      changed = JSON.stringify({ ...record(), ...change });
      storage.setItem(slot(), changed);
    });
    expect(await screen.findByText(ops.movedNotSent)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect([...storage.data.values()]).toEqual([changed]);
    expect(panel()).toBeInTheDocument();
  });

  it("takes a new press, out of recovery, to start again", async () => {
    await pressThrough(() => storage.clear());
    expect(await screen.findByText(ops.settledElsewhere)).toBeInTheDocument();
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    expect(createSubmit()).toHaveTextContent(copy.submit);
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).not.toBe(creates()[0]![1]);
  });

  it("an empty slot at the press is not a fresh start either", async () => {
    await loseCreate();
    await show();
    fill("chipped");
    storage.clear();
    await press(createSubmit());
    expect(await screen.findByText(ops.settledElsewhere)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect(storage.data.size).toBe(0);
  });

  it("an unreadable slot allows only checking and discarding", async () => {
    await loseCreate();
    storage.setItem(slot(), "junk");
    await show();
    fill("chipped");
    expect(createSubmit()).toBeDisabled();
    fireEvent.submit(createSubmit().closest("form")!);
    expect(panelButtons()).toEqual([ops.checkAgain, ops.startOver]);
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect([...storage.data.values()]).toEqual(["junk"]);
  });
});

describe("only what was entered again is sent (blocker 2)", () => {
  it("the panel sends nothing: the form is the one way, and its button says so", async () => {
    const key = await loseCreate();
    await show();
    expect(panelButtons()).toEqual([ops.checkAgain, ops.startOver]);
    expect(createSubmit()).toHaveTextContent(ops.sendAgain);
    fill("edited");
    await press(createSubmit());
    expect(await screen.findByText(ops.mismatch)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    fill("chipped");
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]).toEqual([creates()[0]![0], key]);
  });

  it("an edit in the same mount does not go out as the old values", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await show();
    fill("old");
    await press(createSubmit());
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    fill("new");
    await press(createSubmit());
    expect(await screen.findByText(ops.mismatch)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });

  it("a lost decision is resent only as the verdict the person chooses", async () => {
    const key = await loseDecision();
    await show();
    expect(panelButtons()).toEqual([ops.checkAgain, ops.forget]);
    await rejectReturn(screen);
    expect(await screen.findByText(ops.mismatch)).toBeInTheDocument();
    await digestsSettled();
    expect(decisions()).toHaveLength(1);
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    await press(button(life.approve));
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(decisions()).toHaveLength(2);
    expect(decisions()[1]![1]).toMatchObject({ approved: true });
    expect(decisions()[1]![2]).toBe(key);
  });
});

describe("the discard takes exactly what was shown (blocker 5)", () => {
  async function openDiscard() {
    await loseCreate();
    await show();
    await press(button(ops.startOver));
    return screen.findByRole("dialog", { name: ops.startOverTitle });
  }
  const confirm = (dialog: HTMLElement) =>
    press(within(dialog).getByRole("button", { name: ops.startOver }));

  it("takes nothing when the slot is replaced on the read that compares", async () => {
    const dialog = await openDiscard();
    const getItem = storage.getItem;
    const newer = JSON.stringify({ ...record(), starts: 2 });
    const name = slot();
    let replaced = false;
    storage.getItem = (key) => {
      if (!replaced) {
        replaced = true;
        storage.data.set(name, newer);
      }
      return getItem(key);
    };
    const removals = vi.spyOn(storage, "removeItem");
    await confirm(dialog);
    await digestsSettled();
    expect(removals).not.toHaveBeenCalled();
    expect([...storage.data.values()]).toEqual([newer]);
    expect(within(dialog).getByText(ops.changed)).toBeInTheDocument();
  });

  it("says the attempt was settled elsewhere when it has gone, not that it was discarded", async () => {
    const dialog = await openDiscard();
    storage.clear();
    await confirm(dialog);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText(ops.settledElsewhere)).toBeInTheDocument();
    expect(noPanel()).toBeNull();
  });

  it("asks again for an unreadable slot whose text was replaced", async () => {
    await loseCreate();
    storage.setItem(slot(), "junk");
    await show();
    await press(button(ops.startOver));
    const dialog = await screen.findByRole("dialog", { name: ops.startOverTitle });
    storage.setItem(slot(), "other junk");
    await confirm(dialog);
    expect(within(dialog).getByText(ops.changed)).toBeInTheDocument();
    await digestsSettled();
    expect([...storage.data.values()]).toEqual(["other junk"]);
    await confirm(dialog);
    await digestsSettled();
    expect(storage.data.size).toBe(0);
  });

  it("stays closed when Cancel overtakes the read after a changed slot", async () => {
    const dialog = await openDiscard();
    storage.setItem(slot(), JSON.stringify({ ...record(), starts: 2 }));
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: ops.startOver }));
      fireEvent.click(within(dialog).getByRole("button", { name: ops.cancel }));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(1);
  });

  it("removes once for a doubled confirm, and does not reopen after Cancel", async () => {
    const dialog = await openDiscard();
    const removals = vi.spyOn(storage, "removeItem");
    const yes = within(dialog).getByRole("button", { name: ops.startOver });
    await act(async () => {
      fireEvent.click(yes);
      fireEvent.click(yes);
    });
    await digestsSettled();
    expect(removals.mock.calls).toHaveLength(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(ops.settledElsewhere)).toBeNull();
  });
});

describe("a failure on the way is said, and never read as nothing (blocker 6)", () => {
  it("a throwing key generator sends nothing and leaves the form usable", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementationOnce(() => {
      throw new Error("no entropy");
    });
    await show();
    fill();
    await press(createSubmit());
    expect(await screen.findByText(ops.notSent)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(0);
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });

  it("a failure after the slot was taken gives it back: nothing was sent", async () => {
    await show();
    fill();
    vi.spyOn(FormData.prototype, "set").mockImplementationOnce(() => {
      throw new Error("no form data");
    });
    await press(createSubmit());
    expect(await screen.findByText(ops.notSent)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(0);
    expect(storage.data.size).toBe(0);
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });

  it("a browser that cannot fingerprint the retry says so, not that the values differ", async () => {
    await loseCreate();
    await show();
    fill("chipped");
    vi.spyOn(globalThis.crypto.subtle, "digest").mockRejectedValueOnce(new Error("no"));
    await press(createSubmit());
    expect(await screen.findByText(ops.storage)).toBeInTheDocument();
    expect(screen.queryByText(ops.mismatch)).toBeNull();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).toBe(creates()[0]![1]);
  });

  it("an unreadable storage at settlement is not hidden behind a plain denial", async () => {
    api.submitCreateReturn.mockImplementationOnce(async () => {
      storage.failing.add("getItem");
      return { outcome: "forbidden" };
    });
    await show();
    fill();
    await press(createSubmit());
    expect(await screen.findByText(ops.storageAfter)).toBeInTheDocument();
    expect(document.body.textContent).toContain(guard.checkListFirst);
    // a plain denial the slot could not record: neutral, and said to be unchecked
    expect(deniedPanel()).toHaveTextContent(
      ops.recoveryUnchecked.replace("{what}", ops.what.create),
    );
    expect(screen.queryByText(ops.storage)).toBeNull();
    const key = creates()[0]![1];
    storage.failing.clear();
    await press(button(ops.checkAgain));
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).toBe(key);
  });

  it("a proven success whose record cannot be removed stays a success, with no resend offered", async () => {
    api.submitCreateReturn.mockImplementation(async () => {
      storage.failing.add("removeItem");
      const line = returnItemJson({ quantity: 1, reasonCode: "damaged", reasonNote: null });
      items = [returnJson({ items: [line] })];
      return { outcome: "ok", data: { returnId: RETURN_ID, status: "requested", replay: false } };
    });
    await show();
    fill();
    await press(createSubmit());
    expect(await screen.findByText(copy.opened)).toBeInTheDocument();
    expect(screen.getByText(ops.storageAfter)).toBeInTheDocument();
    expect(noPanel()).toBeNull();
    expect(document.body.textContent).not.toContain("nothing was sent");
    // the key is still held: nothing can be started until the record has been cleared
    fill();
    expect(createSubmit()).toBeDisabled();
    fireEvent.submit(createSubmit().closest("form")!);
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });
});

describe("a return that moved on since the attempt is not sent again (blocker 8)", () => {
  it.each([
    ["the attempt committed", { status: "approved", approved: true, version: 4 }],
    ["something else changed", { version: 4 }],
  ])("after a live refresh where %s", async (_n, moved) => {
    items = [returnJson()];
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    const view = await show();
    await press(button(life.approve));
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    items = [returnJson(moved)];
    await act(async () => view.rerender(await page()));
    expect(panel()).toHaveTextContent(ops.recoveryChanged.replace("{what}", ops.what.decision));
    expect(panel()).not.toHaveTextContent(ops.reenter);
    for (const name of [life.approve, life.reject]) {
      const verdict = screen.queryByRole("button", { name });
      if (verdict !== null) expect(verdict).toBeDisabled();
    }
    expect(panelButtons()).toEqual([ops.checkAgain, ops.forget]);
    await digestsSettled();
    expect(decisions()).toHaveLength(1);
  });

  it("after a remount, and forgetting it is the way out", async () => {
    await loseDecision();
    expect(record()["expectedVersion"]).toBe(3);
    items = [returnJson({ version: 4 })];
    await show();
    expect(panel()).toHaveTextContent(ops.recoveryChanged.replace("{what}", ops.what.decision));
    expect(button(life.approve)).toBeDisabled();
    expect(screen.queryByText(ops.mismatch)).toBeNull();
    await press(button(ops.forget));
    const dialog = await screen.findByRole("dialog", { name: ops.forgetTitle });
    await press(within(dialog).getByRole("button", { name: ops.forget }));
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    await press(button(life.approve));
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(decisions()).toHaveLength(2);
    expect(decisions()[1]![2]).not.toBe(decisions()[0]![2]);
  });

  it("says it cannot be verified when the record has no version", async () => {
    await loseDecision();
    const { expectedVersion: _version, ...older } = record();
    storage.setItem(slot(), JSON.stringify(older));
    await show();
    expect(panel()).toHaveTextContent(ops.recoveryUnverified.replace("{what}", ops.what.decision));
    expect(button(life.approve)).toBeDisabled();
    await digestsSettled();
    expect(decisions()).toHaveLength(1);
  });
});

describe("a retained key after a plain denial is visible (blocker 9)", () => {
  it.each([
    ["unauthorized", { outcome: "unauthorized" }, en.formErrors.unauthorized],
    ["forbidden", { outcome: "forbidden" }, en.formErrors.forbidden],
    ["not found", { outcome: "not_found" }, guard.notFound],
    ["concurrency", { outcome: "conflict", message: "m", code: "CONCURRENCY" }, guard.refused],
  ])("%s: the reason alone, a neutral panel, and both ways on", async (_n, answer, reason) => {
    api.submitCreateReturn.mockResolvedValueOnce(answer);
    const view = await show();
    fill("chipped");
    await press(createSubmit());
    expect((await screen.findByRole("alert")).textContent).toContain(reason);
    expect(screen.getByRole("alert").textContent).not.toContain(guard.createUnconfirmed);
    const neutral = ops.recoveryDenied.replace("{what}", ops.what.create);
    expect(deniedPanel()).toHaveTextContent(neutral);
    expect(deniedPanel()).not.toHaveTextContent(
      ops.recoveryBody.replace("{what}", ops.what.create),
    );
    expect(noPanel()).toBeNull();

    fill("edited");
    await press(createSubmit());
    expect(await screen.findByText(ops.mismatchDenied)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);

    view.unmount();
    await show();
    expect(deniedPanel()).toHaveTextContent(neutral);
    const key = creates()[0]![1];
    api.submitCreateReturn.mockResolvedValue(answer);
    fill("chipped");
    await press(createSubmit());
    // a second start of the key: now it is shared, and said so
    expect((await screen.findByRole("alert")).textContent).toContain(guard.createUnconfirmed);
    expect(creates()[1]![1]).toBe(key);
    expect(panel()).toHaveTextContent(ops.recoveryBody.replace("{what}", ops.what.create));
    await digestsSettled();
    expect(onlyRecord(storage).starts).toBe(2);
  });

  it("can be given up, and the next send is a new key", async () => {
    api.submitCreateReturn.mockResolvedValueOnce({ outcome: "forbidden" });
    await show();
    fill();
    await press(createSubmit());
    await screen.findByRole("alert");
    await press(button(ops.startOver));
    const dialog = await screen.findByRole("dialog", { name: ops.startOverTitle });
    await press(within(dialog).getByRole("button", { name: ops.startOver }));
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    fill("edited");
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).not.toBe(creates()[0]![1]);
  });
});

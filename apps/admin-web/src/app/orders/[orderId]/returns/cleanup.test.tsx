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
import type { ReturnActionState } from "@/lib/returns/action-state";
import type * as PendingModule from "@/lib/returns/pending-operation";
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
import type * as ActionsModule from "./actions";

/*
 * T4b-1 fix round 3 — the cleanup hold (P1, Q2): a final answer whose key may still be in the slot starts nothing until
 * a read shows the slot holds it no longer. Only that read decides, and a late one decides nothing.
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
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  readSession: vi.fn(),
  refresh: vi.fn(),
  /** Stands in for the decision action where a test needs an answer no live route gives a decision. */
  decide: vi.fn(),
  /** Each read of the slot waits for the next of these after it has read. */
  gates: [] as Promise<void>[],
}));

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
vi.mock("./actions", async (original) => ({
  ...(await original<typeof ActionsModule>()),
  decideReturnAction: mocks.decide,
}));
vi.mock("@/lib/returns/pending-operation", async (original) => {
  const real = await original<typeof PendingModule>();
  return {
    ...real,
    readPending: async (...args: Parameters<typeof real.readPending>) => {
      const read = await real.readPending(...args);
      await mocks.gates.shift();
      return read;
    },
  };
});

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
const region = (name: string) => screen.queryByRole("region", { name });
const cleanup = () => screen.getByRole("region", { name: ops.provenTitle });
const settled = () => screen.getByRole("region", { name: ops.settledTitle });
const checkIn = (panel: HTMLElement) =>
  press(within(panel).getByRole("button", { name: ops.checkAgain }));
const slot = () => [...storage.data.keys()][0]!;
const text = () => [...storage.data.values()][0]!;
const record = () => JSON.parse(text()) as Record<string, unknown>;

const mug = () => within(screen.getByRole("group", { name: /^Mug/ }));
const createSubmit = () =>
  screen
    .getByRole("group", { name: /^Mug/ })
    .closest("form")!
    .querySelector<HTMLButtonElement>('button[type="submit"]')!;

function fill() {
  const box = mug().getByRole("checkbox") as HTMLInputElement;
  if (!box.checked) fireEvent.click(box);
  fireEvent.change(mug().getByLabelText(copy.quantityLabel), { target: { value: "1" } });
  fireEvent.change(mug().getByLabelText(copy.reasonCodeLabel), { target: { value: "damaged" } });
}

const creates = () => api.submitCreateReturn.mock.calls as [unknown, string][];

/** The next read of the slot reads now and answers when released. */
function holdRead() {
  let release!: () => void;
  mocks.gates.push(new Promise<void>((yes) => (release = yes)));
  return async () => {
    await act(async () => {
      release();
      // one turn of the event loop, after everything the read's answer set off
      await new Promise((yes) => setTimeout(yes, 0));
    });
  };
}

/** A proven create whose record could not be removed: the success, and the cleanup hold. */
async function proveWith(method: "removeItem" | "getItem") {
  api.submitCreateReturn.mockImplementationOnce(async () => {
    storage.failing.add(method);
    const line = returnItemJson({ quantity: 1, reasonCode: "damaged", reasonNote: null });
    items = [returnJson({ items: [line] })];
    return { outcome: "ok", data: { returnId: RETURN_ID, status: "requested", replay: false } };
  });
  api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
  await show();
  fill();
  await press(createSubmit());
  expect(await screen.findByText(copy.opened)).toBeInTheDocument();
  return creates()[0]![1];
}

/** A create whose reply was lost: the recovery panel, with the same values entered again. */
async function loseCreate() {
  api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
  await show();
  fill();
  await press(createSubmit());
  expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
  return creates()[0]![1];
}

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  mocks.gates.length = 0;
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

describe("a replacement is installed before anything can start (P1)", () => {
  /** The cleanup finds another record under the slot, and the read that would install it fails. */
  async function replacedAndUnread(replacement: () => string) {
    await proveWith("removeItem");
    storage.failing.clear();
    const bytes = replacement();
    storage.setItem(slot(), bytes);
    const getItem = storage.getItem;
    let reads = 0;
    // the removal reads once; the read that decides is the second
    storage.getItem = (key) => {
      reads += 1;
      if (reads > 1) throw new Error("storage refused");
      return getItem(key);
    };
    await checkIn(cleanup());
    storage.getItem = getItem;
    return bytes;
  }
  const sameIntent = () => JSON.stringify({ ...record(), key: "another-key" });

  async function expectNothingStarts() {
    const writes = vi.spyOn(storage, "setItem");
    const mint = vi.spyOn(globalThis.crypto, "randomUUID");
    fill();
    expect(createSubmit()).toBeDisabled();
    await act(async () => {
      fireEvent.click(createSubmit());
      createSubmit().form!.requestSubmit();
    });
    await digestsSettled();
    expect(writes).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
    expect(creates()).toHaveLength(1);
  }

  it("keeps the hold, the success and a storage warning when the read fails", async () => {
    await replacedAndUnread(sameIntent);
    expect(cleanup()).toBeInTheDocument();
    expect(screen.getByText(copy.opened)).toBeInTheDocument();
    expect(screen.getByText(ops.storageAfter)).toBeInTheDocument();
    await expectNothingStarts();
  });

  it("then shows the replacement as it is, and only a matching resend uses its key", async () => {
    const bytes = await replacedAndUnread(sameIntent);
    await checkIn(cleanup());
    expect(region(ops.recoveryTitle)).toBeInTheDocument();
    expect(region(ops.provenTitle)).toBeNull();
    expect(text()).toBe(bytes);
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    fill();
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[1]![1]).toBe("another-key");
  });

  it("shows an invalid replacement as unreadable and leaves its bytes", async () => {
    const bytes = await replacedAndUnread(() => "junk");
    await expectNothingStarts();
    await checkIn(cleanup());
    expect(screen.getByRole("region", { name: ops.recoveryTitle })).toHaveTextContent(
      ops.recoveryUnreadable.replace("{what}", ops.what.create),
    );
    expect(text()).toBe("junk");
    expect(bytes).toBe("junk");
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });

  it("releases the hold once a read shows the slot empty", async () => {
    const key = await proveWith("removeItem");
    storage.failing.clear();
    storage.clear();
    await checkIn(cleanup());
    expect(region(ops.provenTitle)).toBeNull();
    expect(region(ops.recoveryTitle)).toBeNull();
    expect(screen.queryByText(ops.storageAfter)).toBeNull();
    fill();
    await press(createSubmit());
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    expect(creates()[1]![1]).not.toBe(key);
  });

  it.each(["removeItem", "getItem"] as const)(
    "keeps the hold and the warning while %s still fails",
    async (method) => {
      await proveWith(method);
      await checkIn(cleanup());
      expect(cleanup()).toBeInTheDocument();
      expect(screen.getByText(ops.storageAfter)).toBeInTheDocument();
      expect(screen.queryByText(ops.storage)).toBeNull();
      expect(screen.getByText(copy.opened)).toBeInTheDocument();
    },
  );

  it("swaps the hold for the replacement in one step", async () => {
    await proveWith("removeItem");
    storage.failing.clear();
    storage.setItem(slot(), sameIntent());
    let between = 0;
    const observer = new MutationObserver(() => {
      if (region(ops.provenTitle) === null && region(ops.recoveryTitle) === null) between += 1;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    // not inside an async act, which would render both steps at once
    fireEvent.click(within(cleanup()).getByRole("button", { name: ops.checkAgain }));
    await screen.findByRole("region", { name: ops.recoveryTitle });
    observer.disconnect();
    expect(between).toBe(0);
  });
});

describe("a late check changes nothing", () => {
  it("after a newer check released the hold", async () => {
    await proveWith("removeItem");
    const release = holdRead();
    await checkIn(cleanup());
    storage.failing.clear();
    await checkIn(cleanup());
    expect(region(ops.provenTitle)).toBeNull();
    await release();
    expect(screen.queryByText(ops.storageAfter)).toBeNull();
    expect(region(ops.provenTitle)).toBeNull();
    expect(region(ops.recoveryTitle)).toBeNull();
  });

  it("after a newer check found nothing saved", async () => {
    await loseCreate();
    const release = holdRead();
    await checkIn(screen.getByRole("region", { name: ops.recoveryTitle }));
    storage.clear();
    await checkIn(screen.getByRole("region", { name: ops.recoveryTitle }));
    expect(region(ops.recoveryTitle)).toBeNull();
    await release();
    expect(region(ops.recoveryTitle)).toBeNull();
  });

  it("after a submit moved the record on", async () => {
    const key = await loseCreate();
    const release = holdRead();
    await checkIn(screen.getByRole("region", { name: ops.recoveryTitle }));
    fill();
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    expect(record()["starts"]).toBe(2);
    await release();
    fill();
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    expect(screen.queryByText(ops.movedNotSent)).toBeNull();
    await digestsSettled();
    expect(creates()).toHaveLength(3);
    expect(creates()[2]![1]).toBe(key);
  });

  it("after the discard dialog gave the record up", async () => {
    await loseCreate();
    const release = holdRead();
    await checkIn(screen.getByRole("region", { name: ops.recoveryTitle }));
    await press(button(ops.startOver));
    const dialog = await screen.findByRole("dialog", { name: ops.startOverTitle });
    await press(within(dialog).getByRole("button", { name: ops.startOver }));
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    await release();
    expect(region(ops.recoveryTitle)).toBeNull();
  });
});

describe("a check pressed on top of something else", () => {
  it("does not cancel a discard dialog that is still opening, nor lock the form", async () => {
    await loseCreate();
    const release = holdRead();
    await press(button(ops.startOver));
    await checkIn(screen.getByRole("region", { name: ops.recoveryTitle }));
    await release();
    const dialog = await screen.findByRole("dialog", { name: ops.startOverTitle });
    await press(within(dialog).getByRole("button", { name: ops.cancel }));
    fill();
    await press(createSubmit());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
  });

  it("does not bring back a record that a submit made in the same step then settled", async () => {
    await loseCreate();
    api.submitCreateReturn.mockResolvedValue({
      outcome: "ok",
      data: { returnId: RETURN_ID, status: "requested", replay: true },
    });
    const line = returnItemJson({ quantity: 1, reasonCode: "damaged", reasonNote: null });
    items = [returnJson({ items: [line] })];
    fill();
    const check = within(screen.getByRole("region", { name: ops.recoveryTitle })).getByRole(
      "button",
      { name: ops.checkAgain },
    );
    const release = holdRead();
    await act(async () => {
      fireEvent.click(createSubmit());
      fireEvent.click(check);
    });
    await release();
    expect(await screen.findByText(copy.openedBefore)).toBeInTheDocument();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    expect(region(ops.recoveryTitle)).toBeNull();
  });
});

describe("a settled answer whose record stays holds too, and claims nothing done (Q2)", () => {
  const answer = (extra: Partial<Extract<ReturnActionState, { status: "error" }>>) =>
    ({
      status: "error",
      fieldErrors: {},
      sent: true,
      pending: "clear",
      kind: "refused",
      message: "",
      ...extra,
    }) as ReturnActionState;
  const ANSWERS: [string, ReturnActionState, string][] = [
    [
      "a final conflict",
      answer({ code: "RETURN_DECISION_CONFLICT", message: "Another decision is stored." }),
      "Another decision is stored.",
    ],
    [
      "check Payments",
      answer({
        kind: "check_payments",
        message: guard.refundCheckPayments,
        decision: { outcome: "refund", amountMinor: 1000, currency: "EGP" },
      }),
      guard.refundCheckPayments,
    ],
  ];
  const decisions = () => mocks.decide.mock.calls as [unknown, FormData][];
  const keyOf = (index: number) => decisions()[index]![1].get("idempotencyKey");

  async function decide(given: ReturnActionState, fail?: "removeItem" | "getItem") {
    items = [returnJson()];
    mocks.decide.mockImplementation(async () => {
      if (fail) storage.failing.add(fail);
      return given;
    });
    await show();
    await press(button(life.approve));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  }

  describe.each(ANSWERS)("%s", (_n, given, said) => {
    it("removes the record and offers no cleanup when it can", async () => {
      await decide(given);
      expect(screen.getByRole("alert")).toHaveTextContent(said);
      await digestsSettled();
      expect(storage.data.size).toBe(0);
      expect(region(ops.settledTitle)).toBeNull();
      expect(region(ops.recoveryTitle)).toBeNull();
    });

    it.each(["removeItem", "getItem"] as const)(
      "holds everything but the cleanup while %s fails",
      async (method) => {
        await decide(given, method);
        expect(screen.getByRole("alert")).toHaveTextContent(said);
        expect(settled()).toBeInTheDocument();
        expect(region(ops.recoveryTitle)).toBeNull();
        expect(region(ops.provenTitle)).toBeNull();
        expect(document.body.textContent).not.toContain(life.approvedDone);
        expect(screen.queryByRole("button", { name: ops.forget })).toBeNull();
        for (const name of [life.approve, life.reject]) {
          const verdict = screen.queryByRole("button", { name });
          if (verdict === null) continue;
          expect(
            verdict.hasAttribute("disabled") || verdict.getAttribute("aria-disabled") === "true",
          ).toBe(true);
          await press(verdict);
        }
        expect(screen.queryByRole("dialog")).toBeNull();
        await digestsSettled();
        expect(decisions()).toHaveLength(1);
      },
    );

    it("keeps the hold past Dismiss, and frees the form once the record is gone", async () => {
      await decide(given, "removeItem");
      await press(button(ops.dismiss));
      expect(settled()).toBeInTheDocument();
      storage.failing.clear();
      await checkIn(settled());
      expect(region(ops.settledTitle)).toBeNull();
      await digestsSettled();
      expect(storage.data.size).toBe(0);
      await press(button(life.approve));
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      await digestsSettled();
      expect(decisions()).toHaveLength(2);
      expect(keyOf(1)).not.toBe(keyOf(0));
    });
  });

  it("holds a resend's recovery too when the slot cannot be read afterwards", async () => {
    items = [returnJson()];
    mocks.decide.mockResolvedValueOnce(
      answer({ kind: "unknown", pending: "keep", message: guard.unknownResult }),
    );
    await show();
    await press(button(life.approve));
    expect(await screen.findByRole("region", { name: ops.recoveryTitle })).toBeInTheDocument();
    mocks.decide.mockImplementation(async () => {
      storage.failing.add("getItem");
      return ANSWERS[0]![1];
    });
    await press(button(life.approve));
    expect(await screen.findByRole("region", { name: ops.settledTitle })).toBeInTheDocument();
    expect(region(ops.recoveryTitle)).toBeNull();
  });
});

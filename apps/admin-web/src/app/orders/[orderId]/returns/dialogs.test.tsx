import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  deferred,
  installStorage,
  ORDER,
  returnableLine,
  type Deferred,
  type FakeStorage,
} from "@/components/orders/returns/test-harness";
import {
  LINE_A,
  LINE_B,
  ORDER_ID,
  OTHER_RETURN_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
} from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/*
 * T4b-1 fix round 1 — the one confirm dialog, what inspection asks before it may send, and which line an unsettled
 * inspection belongs to.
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

const copy = en.returnLifecycle;
const facts = en.returnScreen;
const ops = en.returnOps;

type Json = Record<string, unknown>;
let storage: FakeStorage;
let items: Json[];
let answer: Deferred<unknown>;

const list = () => returnListJson({ items, returnable: [returnableLine(LINE_A, 0)] });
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
/** What a browser does for Enter on a focused button. */
const enter = async (element: HTMLElement) => {
  element.focus();
  expect(document.activeElement).toBe(element);
  await act(async () => {
    if (fireEvent.keyDown(element, { key: "Enter" })) fireEvent.click(element);
  });
};
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const heading = (number = 1) =>
  screen.getByRole("heading", { name: facts.returnTitle.replace("{number}", String(number)) });
const card = (number: number) => within(heading(number).closest<HTMLElement>("[data-return]")!);
const inspected = (state: "full" | "legacy", passed: boolean) => ({
  state,
  passed,
  note: null,
  confirmedQuantity: state === "full" ? 2 : null,
  actorId: state === "full" ? "staff-2" : null,
  at: null,
});
const received = (status: string, overrides: Json = {}): Json =>
  returnJson({
    status,
    receipt: {
      kind: "manual",
      actorId: "staff-1",
      receivedAt: "2026-12-02T10:00:00.000Z",
      note: null,
    },
    receiptEvidence: "recorded",
    ...overrides,
  });

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  items = [returnJson()];
  answer = deferred<unknown>();
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: list() }));
  api.submitDecision.mockImplementation(() => answer.take());
  api.submitRejectItems.mockImplementation(() => answer.take());
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockResolvedValue({
    roles: ["operator"],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
});

/** The two rejections, each behind the same dialog. */
const REJECTIONS = [
  {
    name: "rejecting a return",
    current: () => returnJson(),
    trigger: () => copy.reject,
    title: copy.rejectReturnTitle,
    warning: copy.rejectReturnWarning,
    confirm: copy.rejectReturnConfirm,
    calls: () => api.submitDecision.mock.calls,
    noteInDialog: false,
    // in the form behind the dialog
    noteInput: () =>
      within(
        screen.getByRole("button", { name: copy.approve, hidden: true }).closest("form")!,
      ).getByLabelText(copy.decisionNoteLabel),
    done: "rejected",
    moved: () => returnJson({ status: "approved", approved: true, version: 4 }),
  },
  {
    name: "rejecting items",
    current: () =>
      received("inspection_completed", {
        items: [returnItemJson({ inspection: inspected("full", false) })],
      }),
    trigger: () => copy.rejectItems,
    title: copy.rejectTitle,
    warning: copy.rejectWarning,
    confirm: copy.rejectItems,
    calls: () => api.submitRejectItems.mock.calls,
    noteInDialog: true,
    noteInput: () => within(screen.getByRole("dialog")).getByLabelText(copy.rejectNoteLabel),
    done: "items_rejected",
    moved: () => received("items_accepted", { version: 4 }),
  },
] as const;

describe.each(REJECTIONS)("$name asks first (blocker 7)", (rejection) => {
  const trigger = () => screen.getByRole("button", { name: rejection.trigger(), hidden: false });
  const dialog = () => screen.getByRole("dialog", { name: rejection.title });
  const inDialog = (name: string) => within(dialog()).getByRole("button", { name });

  async function open() {
    const view = await show();
    trigger().focus();
    await press(trigger());
    return view;
  }
  async function confirmByKeyboard() {
    await enter(inDialog(rejection.confirm));
    await act(async () => answer.taken);
  }
  beforeEach(() => {
    items = [rejection.current()];
  });

  it("sends nothing on the first press, and starts on Cancel", async () => {
    await open();
    expect(dialog()).toHaveAccessibleDescription(rejection.warning);
    expect(document.activeElement).toBe(inDialog(ops.cancel));
    await digestsSettled();
    expect(rejection.calls()).toHaveLength(0);
    expect(storage.data.size).toBe(0);
    await press(inDialog(ops.cancel));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
  });

  it("keeps focus inside, on Cancel, when the keyboard sends it", async () => {
    await open();
    await confirmByKeyboard();
    await digestsSettled();
    expect(rejection.calls()).toHaveLength(1);
    expect(document.activeElement).toBe(inDialog(ops.cancel));
  });

  it("shows a refusal inside and focuses it, even with the eligibility gone", async () => {
    const view = await open();
    await confirmByKeyboard();
    items = [rejection.moved()];
    const refreshed = await page();
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    await act(async () => {
      answer.resolve({ outcome: "conflict", message: "m", code: "BUSINESS_RULE" });
      view.rerender(refreshed);
    });
    const alert = await within(dialog()).findByRole("alert");
    expect(document.activeElement).toBe(alert);
    expect(inDialog(rejection.confirm)).toBeDisabled();
  });

  it.each([
    ["Cancel", () => fireEvent.click(inDialog(ops.cancel))],
    ["Escape", () => fireEvent.keyDown(dialog(), { key: "Escape" })],
  ])("leaves a refusal with %s for the trigger", async (_n, leave) => {
    await open();
    await confirmByKeyboard();
    await act(async () => answer.resolve({ outcome: "forbidden" }));
    await within(dialog()).findByRole("alert");
    await act(async () => {
      leave();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
  });

  it.each([
    ["Cancel", () => fireEvent.click(inDialog(ops.cancel))],
    ["Escape", () => fireEvent.keyDown(dialog(), { key: "Escape" })],
  ])("goes to Dismiss after %s when the trigger is gone with the refusal", async (_n, leave) => {
    const view = await open();
    await confirmByKeyboard();
    items = [rejection.moved()];
    const refreshed = await page();
    await act(async () => {
      answer.resolve({ outcome: "forbidden" });
      view.rerender(refreshed);
    });
    await within(dialog()).findByRole("alert");
    await act(async () => {
      leave();
    });
    await waitFor(() => expect(document.activeElement).toBe(button(ops.dismiss)));
  });

  it.each([
    ["Cancel", () => fireEvent.click(inDialog(ops.cancel))],
    ["Escape", () => fireEvent.keyDown(dialog(), { key: "Escape" })],
  ])(
    "closes on %s while pending, sends once, and success lands on the heading",
    async (_n, leave) => {
      const view = await open();
      await confirmByKeyboard();
      await act(async () => {
        leave();
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      items = [rejection.moved()];
      const refreshed = await page();
      await act(async () => {
        answer.resolve({ outcome: "ok", data: { returnId: RETURN_ID, status: rejection.done } });
        view.rerender(refreshed);
      });
      await screen.findByRole("button", { name: ops.dismiss });
      await digestsSettled();
      expect(rejection.calls()).toHaveLength(1);
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(heading()));
    },
  );

  it("closes itself on success when left open, and focus goes to the heading", async () => {
    await open();
    await confirmByKeyboard();
    // the answer alone: the refreshed page arrives later
    await act(async () =>
      answer.resolve({ outcome: "ok", data: { returnId: RETURN_ID, status: rejection.done } }),
    );
    await screen.findByRole("button", { name: ops.dismiss });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("closes an unsent confirm for good when the return moves", async () => {
    const view = await open();
    const before = items;
    items = [rejection.moved()];
    const moved = await page();
    await act(async () => view.rerender(moved));
    expect(screen.queryByRole("dialog")).toBeNull();
    items = before;
    const back = await page();
    await act(async () => view.rerender(back));
    expect(screen.queryByRole("dialog")).toBeNull();
    await digestsSettled();
    expect(rejection.calls()).toHaveLength(0);
    expect(storage.data.size).toBe(0);
  });

  it("asks again when it is an unsettled attempt being sent again", async () => {
    const write = () => fireEvent.change(rejection.noteInput(), { target: { value: "wet box" } });
    /** The note is typed in the dialog where it has one, else in the form before the press. */
    async function openWithNote() {
      if (rejection.noteInDialog) {
        const view = await open();
        write();
        return view;
      }
      const view = await show();
      write();
      trigger().focus();
      await press(trigger());
      return view;
    }
    const view = await openWithNote();
    await confirmByKeyboard();
    await act(async () => answer.resolve({ outcome: "unknown" }));
    expect(await within(dialog()).findByRole("alert")).toHaveTextContent(
      en.returnGuard.unknownResult,
    );
    view.unmount();
    answer = deferred<unknown>();
    await openWithNote();
    expect(dialog()).toBeInTheDocument();
    await digestsSettled();
    expect(rejection.calls()).toHaveLength(1);
    await confirmByKeyboard();
    await act(async () => answer.resolve({ outcome: "unknown" }));
    expect(await within(dialog()).findByRole("alert")).toBeInTheDocument();
    await digestsSettled();
    expect(rejection.calls()).toHaveLength(2);
    const [first, again] = rejection.calls() as unknown as unknown[][];
    expect(JSON.stringify(first)).toContain("wet box");
    expect(again).toEqual(first);
  });
});

describe("one dialog on the page, across returns", () => {
  it("opens no second rejection, either way round", async () => {
    items = [returnJson(), returnJson({ id: OTHER_RETURN_ID })];
    await show();
    const first = card(1).getByRole("button", { name: copy.reject });
    const second = card(2).getByRole("button", { name: copy.reject });
    const portals = () => document.querySelectorAll('[role="dialog"]').length;
    const cancel = () =>
      press(within(screen.getByRole("dialog")).getByRole("button", { name: ops.cancel }));
    for (const [one, other] of [
      [first, second],
      [second, first],
    ] as const) {
      await press(one);
      await press(other);
      expect(portals()).toBe(1);
      await cancel();
      expect(portals()).toBe(0);
    }
    await digestsSettled();
    expect(api.submitDecision).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(0);
  });
});

describe("the shell leaves another dialog's focus alone (blocker 7)", () => {
  it("does not move focus out of an open dialog when another answer lands", async () => {
    items = [returnJson(), returnJson({ id: OTHER_RETURN_ID })];
    await show();
    await press(card(1).getByRole("button", { name: copy.approve }));
    await act(async () => answer.taken);
    await press(card(2).getByRole("button", { name: copy.reject }));
    const dialog = screen.getByRole("dialog", { name: copy.rejectReturnTitle });
    const cancel = within(dialog).getByRole("button", { name: ops.cancel });
    expect(document.activeElement).toBe(cancel);
    await act(async () => answer.resolve({ outcome: "forbidden" }));
    expect(document.activeElement).toBe(cancel);
  });

  it("does not even try to focus a bad field behind an open dialog", async () => {
    items = [returnJson(), returnJson({ id: OTHER_RETURN_ID, status: "approved" })];
    api.submitRma.mockImplementation(() => answer.take());
    await show();
    const number = card(2).getByLabelText(copy.rmaNumberLabel);
    fireEvent.change(number, { target: { value: "R-1" } });
    await press(card(2).getByRole("button", { name: copy.generateRma }));
    await act(async () => answer.taken);
    await press(card(1).getByRole("button", { name: copy.reject }));
    const moved = vi.spyOn(number, "focus");
    await act(async () =>
      answer.resolve({ outcome: "invalid", fields: [{ field: "rmaNumber", message: "m" }] }),
    );
    await waitFor(() => expect(number).toHaveAttribute("aria-invalid", "true"));
    expect(moved).not.toHaveBeenCalled();
  });

  it.each([
    ["a return", () => returnJson(), () => returnJson({ version: 4 }), () => copy.reject],
    [
      "items",
      () => received("inspection_completed"),
      () => received("inspection_completed", { version: 4 }),
      () => copy.rejectItems,
    ],
  ])(
    "goes to Dismiss when rejecting %s leaves a button that cannot be pressed",
    async (_n, current, moved, trigger) => {
      items = [current()];
      const view = await show();
      await press(button(trigger()));
      const dialog = screen.getByRole("dialog");
      const confirm = within(dialog)
        .getAllByRole("button")
        .find((b) => b.getAttribute("type") === "submit")!;
      await press(confirm);
      await act(async () => answer.taken);
      items = [moved()];
      const refreshed = await page();
      await act(async () => {
        answer.resolve({ outcome: "forbidden" });
        view.rerender(refreshed);
      });
      await within(dialog).findByRole("alert");
      await press(within(dialog).getByRole("button", { name: ops.cancel }));
      expect(button(trigger())).toBeDisabled();
      await waitFor(() => expect(document.activeElement).toBe(button(ops.dismiss)));
    },
  );

  it.each([
    ["a refused approval", () => returnJson(), () => copy.approve, () => copy.reject],
    [
      "a refused rejection of the items",
      () => received("inspection_completed"),
      () => copy.rejectItems,
      () => copy.rejectItems,
    ],
  ] as [string, () => Record<string, unknown>, () => string, () => string][])(
    "starts on Cancel again after %s",
    async (_n, current, first, trigger) => {
      items = [current()];
      await show();
      await press(button(first()));
      const opened = screen.queryByRole("dialog");
      if (opened) {
        await press(within(opened).getByRole("button", { name: copy.rejectItems }));
      }
      await act(async () => answer.resolve({ outcome: "forbidden" }));
      // a send waits for its digest: the refusal on screen is what says it has been answered
      await (opened ? within(opened) : screen).findByRole("alert");
      if (opened) await press(within(opened).getByRole("button", { name: ops.cancel }));
      await press(button(trigger()));
      const dialog = screen.getByRole("dialog");
      expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: ops.cancel }));
      if (first() !== trigger()) expect(within(dialog).queryByRole("alert")).toBeNull();
    },
  );

  it("shows the note with the decision and does not let it change while pending", async () => {
    await show();
    fireEvent.change(card(1).getByLabelText(copy.decisionNoteLabel), {
      target: { value: "worn out" },
    });
    await press(button(copy.reject));
    const dialog = screen.getByRole("dialog", { name: copy.rejectReturnTitle });
    expect(dialog).toHaveTextContent("worn out");
    await press(within(dialog).getByRole("button", { name: copy.rejectReturnConfirm }));
    await act(async () => answer.taken);
    await press(within(dialog).getByRole("button", { name: ops.cancel }));
    expect(card(1).getByLabelText(copy.decisionNoteLabel)).toBeDisabled();
    await digestsSettled();
    expect(api.submitDecision.mock.calls[0]![1]).toMatchObject({
      approved: false,
      note: "worn out",
    });
    await waitFor(() => expect(document.activeElement).toHaveAttribute("aria-disabled", "true"));
  });
});

describe("inspection (blocker 13)", () => {
  const line = () => within(screen.getByRole("listitem", { name: "Mug" }));
  const tick = () =>
    line().getByRole("checkbox", { name: copy.inspectionConfirm.replace("{quantity}", "2") });
  const verdict = (name: string) =>
    line().queryByRole("button", { name }) as HTMLButtonElement | null;

  beforeEach(() => {
    items = [received("package_received")];
    api.submitInspection.mockResolvedValue({ outcome: "unknown" });
  });

  it("offers no verdict until the tick, says why, and takes it back with the tick", async () => {
    await show();
    for (const name of [copy.inspectionPass, copy.inspectionFail]) {
      expect(verdict(name)).toBeDisabled();
      expect(verdict(name)).toHaveAccessibleDescription(copy.inspectionConfirmRequired);
    }
    expect(line().getByText(copy.inspectionConfirmRequired)).toBeInTheDocument();
    fireEvent.click(tick());
    expect(verdict(copy.inspectionPass)).toBeEnabled();
    expect(line().queryByText(copy.inspectionConfirmRequired)).toBeNull();
    fireEvent.click(tick());
    expect(verdict(copy.inspectionPass)).toBeDisabled();
    fireEvent.submit(tick().closest("form")!);
    await digestsSettled();
    expect(api.submitInspection).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(0);
  });

  it.each([
    ["passed", true, copy.inspectionPass, copy.inspectionFail],
    ["failed", false, copy.inspectionFail, copy.inspectionPass],
  ])(
    "re-attests an old %s result only as it was recorded",
    async (_n, passed, offered, refused) => {
      api.submitInspection.mockResolvedValue({ outcome: "unknown" });
      items = [
        received("package_received", {
          items: [returnItemJson({ inspection: inspected("legacy", passed) })],
        }),
      ];
      await show();
      expect(verdict(refused)).toBeNull();
      fireEvent.click(tick());
      await press(verdict(offered)!);
      expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
      await digestsSettled();
      expect(api.submitInspection.mock.calls[0]![1]).toMatchObject({
        passed,
        confirmedQuantity: 2,
      });
    },
  );

  it("says which line, with its variant and quantity, each unsettled inspection is", async () => {
    mocks.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: {
        ...ORDER,
        items: [
          { ...ORDER.items[0]!, name: "Mug", variantTitle: "Large" },
          { ...ORDER.items[1]!, name: "Mug", variantTitle: "Small" },
        ],
      },
    });
    items = [
      received("package_received", {
        items: [returnItemJson(), returnItemJson({ orderItemRef: LINE_B, quantity: 1 })],
      }),
    ];
    const view = await show();
    for (const block of screen.getAllByRole("listitem", { name: /^Mug/ })) {
      fireEvent.click(within(block).getByRole("checkbox"));
      await press(within(block).getByRole("button", { name: copy.inspectionPass }));
    }
    await waitFor(() => expect(screen.getAllByText(en.returnGuard.unknownResult)).toHaveLength(2));
    view.unmount();
    await show();
    expect(
      screen.getByRole("region", { name: `${ops.recoveryTitle}: Mug · Large × 2` }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: `${ops.recoveryTitle}: Mug · Small × 1` }),
    ).toBeInTheDocument();
    expect(RETURN_ID).toBeTruthy();
  });
});

describe("a refused close names the button it means (blocker 13)", () => {
  it.each([
    ["decision", `${copy.approve} / ${copy.reject}`],
    ["rma", copy.generateRma],
    ["mark-received", copy.markReceived],
    ["inspection", `${copy.inspectionPass} / ${copy.inspectionFail}`],
    ["accept-decision", copy.acceptItems],
    ["reject-items", copy.rejectItems],
    ["resolution", copy.resolve],
    ["something-new", null],
    ["toString", null],
  ])("%s", async (action, label) => {
    items = [returnJson({ status: "items_rejected" })];
    api.submitClose.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "USE_NAMED_ACTION",
      details: { fromStatus: "items_rejected", toStatus: "closed", action },
    });
    await show();
    await press(button(copy.close));
    const alert = await screen.findByRole("alert");
    if (label === null) expect(alert.textContent).not.toContain("instead");
    else expect(alert).toHaveTextContent(copy.useInstead.replace("{action}", label));
  });
});

describe("a create with nothing ticked (blocker 13)", () => {
  it("marks the boxes invalid beside the sentence that says why", async () => {
    api.fetchReturnsByOrder.mockResolvedValue({
      outcome: "ok",
      list: returnListJson({
        items: [],
        returnable: [returnableLine(LINE_A, 2), returnableLine(LINE_B, 1, 1)],
      }),
    });
    await show();
    await press(button(en.returnCreateForm.submit));
    for (const box of screen.getAllByRole("checkbox")) {
      expect(box).toHaveAttribute("aria-invalid", "true");
      expect(box).toHaveAccessibleDescription(en.returnCreateForm.errorNothingSelected);
    }
  });
});

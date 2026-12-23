import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  deferred,
  installStorage,
  onlyRecord,
  ORDER,
  returnableLine,
  type FakeStorage,
} from "@/components/orders/returns/test-harness";
import {
  LINE_A,
  ORDER_ID,
  OTHER_RETURN_ID,
  RETURN_ID,
  returnJson,
  returnListJson,
} from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/* Wave 3b-1b-3 — the lifecycle owners on the real returns page, with the real actions. */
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
const ops = en.returnOps;

type Json = Record<string, unknown>;
let storage: FakeStorage;
let returns: Json[];

const list = () => returnListJson({ items: returns, returnable: [returnableLine(LINE_A, 0)] });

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

const heading = (number: number) =>
  screen.getByRole("heading", {
    name: en.returnScreen.returnTitle.replace("{number}", `${number}`),
  });
/** One return's whole block: its panels, its card and its actions. */
const block = (number: number) => within(heading(number).closest<HTMLElement>("[data-return]")!);
const type = (scope: ReturnType<typeof within>, label: string, value: string) =>
  fireEvent.change(scope.getByLabelText(label), { target: { value } });

const ok = (returnId: string, status: string) => ({ outcome: "ok", data: { returnId, status } });

/** Rejecting asks first: confirm it, then leave the dialog (the request is not the dialog's). */
async function rejectReturn(scope: ReturnType<typeof block>) {
  await press(scope.getByRole("button", { name: copy.reject }));
  const dialog = screen.getByRole("dialog", { name: copy.rejectReturnTitle });
  await press(within(dialog).getByRole("button", { name: copy.rejectReturnConfirm }));
  await press(within(dialog).getByRole("button", { name: ops.cancel }));
}

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  returns = [returnJson()];
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: list() }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockResolvedValue({
    roles: ["operator"],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
});

describe("decision", () => {
  it("posts the choice and the note, says which, and keeps focus on the return's heading", async () => {
    const answer = deferred<unknown>();
    api.submitDecision.mockImplementation(() => answer.take());
    const view = await show();
    type(block(1), copy.decisionNoteLabel, "  fine  ");
    const approve = block(1).getByRole("button", { name: copy.approve });
    approve.focus();
    await press(approve);
    await act(async () => answer.taken);
    returns = [returnJson({ status: "approved", approved: true, version: 4 })];
    const refreshed = await page();
    await act(async () => {
      answer.resolve(ok(RETURN_ID, "approved"));
      view.rerender(refreshed);
    });
    expect(await screen.findByText(copy.approvedDone)).toBeInTheDocument();
    await digestsSettled();
    expect(api.submitDecision.mock.calls[0]).toEqual([
      RETURN_ID,
      { approved: true, note: "fine" },
      expect.any(String),
    ]);
    expect(screen.queryByRole("button", { name: copy.approve })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(heading(1)));
  });

  it("does not decide on Enter in the note", async () => {
    await show();
    await act(async () => {
      fireEvent.submit(block(1).getByLabelText(copy.decisionNoteLabel).closest("form")!);
    });
    await digestsSettled();
    expect(api.submitDecision).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(0);
  });

  it("keeps two returns apart while both are pending", async () => {
    returns = [returnJson(), returnJson({ id: OTHER_RETURN_ID })];
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    api.submitDecision.mockImplementation((id: string) =>
      id === RETURN_ID ? first.take() : second.take(),
    );
    await show();
    await press(block(1).getByRole("button", { name: copy.approve }));
    await rejectReturn(block(2));
    await act(async () => {
      await first.taken;
      await second.taken;
    });
    expect(block(1).getByRole("button", { name: copy.approving })).toBeDisabled();
    expect(block(2).getByRole("button", { name: copy.rejecting })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    await act(async () => first.resolve(ok(RETURN_ID, "approved")));
    expect(await block(1).findByText(copy.approvedDone)).toBeInTheDocument();
    expect(block(2).queryByText(copy.approvedDone)).toBeNull();
    expect(block(2).queryByRole("alert")).toBeNull();
    expect(block(2).getByRole("button", { name: copy.rejecting })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    await act(async () => second.resolve({ outcome: "forbidden" }));
    expect((await block(2).findByRole("alert")).textContent).toContain(en.formErrors.forbidden);
    expect(block(1).queryByRole("alert")).toBeNull();
    expect(block(1).getByText(copy.approvedDone)).toBeInTheDocument();
  });

  it("shows a lost reply above its own return, resends the same key, and can forget a cached refusal", async () => {
    returns = [returnJson(), returnJson({ id: OTHER_RETURN_ID })];
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    const view = await show();
    type(block(2), copy.decisionNoteLabel, "why");
    await rejectReturn(block(2));
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    view.unmount();

    await show();
    expect(block(1).queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
    const panel = block(2).getByRole("region", { name: ops.recoveryTitle });
    // above the card it belongs to
    expect(
      panel.compareDocumentPosition(heading(2)) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // the panel sends nothing, and the other verdict is not the saved attempt
    expect(within(panel).queryByRole("button", { name: ops.sendAgain })).toBeNull();
    await press(block(2).getByRole("button", { name: copy.approve }));
    expect(await block(2).findByText(ops.mismatch)).toBeInTheDocument();
    await digestsSettled();
    expect(api.submitDecision).toHaveBeenCalledTimes(1);

    // a cached refusal replays for the same key; it stays until a person gives the key up
    api.submitDecision.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "BUSINESS_RULE",
    });
    type(block(2), copy.decisionNoteLabel, "why");
    await rejectReturn(block(2));
    expect((await block(2).findByRole("alert")).textContent).toContain(
      en.returnGuard.attemptUnconfirmed,
    );
    const [first, again] = api.submitDecision.mock.calls as [string, unknown, string][];
    expect(again![2]).toBe(first![2]);
    expect(again![1]).toEqual({ approved: false, note: "why" });

    await press(block(2).getByRole("button", { name: ops.forget }));
    const dialog = await screen.findByRole("dialog", { name: ops.forgetTitle });
    await press(within(dialog).getByRole("button", { name: ops.forget }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    await waitFor(() => expect(document.activeElement).toBe(heading(2)));
  });

  it("refuses a stale page before the call", async () => {
    await show();
    returns = [returnJson({ version: 4 })];
    await press(block(1).getByRole("button", { name: copy.approve }));
    expect(await screen.findByText(en.returnGuard.staleVersion)).toBeInTheDocument();
    await digestsSettled();
    expect(api.submitDecision).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(0);
  });

  it("is not offered to a viewer", async () => {
    mocks.readSession.mockResolvedValue({
      roles: ["viewer"],
      tenantId: "tenant-1",
      principalId: "staff-1",
    });
    await show();
    expect(screen.queryByRole("button", { name: copy.approve })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

describe("the return number", () => {
  beforeEach(() => {
    returns = [returnJson({ status: "approved", approved: true })];
  });

  it("shows an inline error for an empty number and sends nothing", async () => {
    await show();
    await press(block(1).getByRole("button", { name: copy.generateRma }));
    const input = block(1).getByLabelText(copy.rmaNumberLabel);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(copy.rmaRequired);
    expect(document.activeElement).toBe(input);
    await digestsSettled();
    expect(api.submitRma).not.toHaveBeenCalled();
  });

  it("after a refusal, sends the edited number under a new key", async () => {
    api.submitRma.mockResolvedValueOnce({
      outcome: "conflict",
      message: "m",
      code: "BUSINESS_RULE",
    });
    await show();
    type(block(1), copy.rmaNumberLabel, " R-1 ");
    await press(block(1).getByRole("button", { name: copy.generateRma }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(block(1).getByLabelText(copy.rmaNumberLabel)).toHaveValue(" R-1 ");
    await digestsSettled();
    expect(storage.data.size).toBe(0);

    api.submitRma.mockResolvedValue({ outcome: "unknown" });
    type(block(1), copy.rmaNumberLabel, "R-2");
    await press(block(1).getByRole("button", { name: copy.generateRma }));
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    const [one, two] = api.submitRma.mock.calls as [string, string, string][];
    expect([one![1], two![1]]).toEqual(["R-1", "R-2"]);
    expect(two![2]).not.toBe(one![2]);
    await digestsSettled();
    expect(onlyRecord(storage).key).toBe(two![2]);
  });

  it("says it was saved", async () => {
    api.submitRma.mockResolvedValue(ok(RETURN_ID, "rma_generated"));
    await show();
    type(block(1), copy.rmaNumberLabel, "R-1");
    await press(block(1).getByRole("button", { name: copy.generateRma }));
    expect(await screen.findByText(copy.rmaDone)).toBeInTheDocument();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
  });
});

describe("close", () => {
  it.each([
    "rejected",
    "items_rejected",
    "refund_requested",
    "replacement_requested",
    "repair_requested",
  ])("closes a %s return", async (status) => {
    returns = [returnJson({ status })];
    api.submitClose.mockResolvedValue(ok(RETURN_ID, "closed"));
    await show();
    await press(block(1).getByRole("button", { name: copy.close }));
    expect(await screen.findByText(copy.closeDone)).toBeInTheDocument();
    expect(api.submitClose).toHaveBeenCalledWith(RETURN_ID, expect.any(String));
  });

  it.each(["requested", "approved", "rma_generated", "items_accepted", "closed"])(
    "is not offered for a %s return",
    async (status) => {
      returns = [returnJson({ status })];
      await show();
      expect(screen.queryByRole("button", { name: copy.close })).toBeNull();
    },
  );

  it.each([
    ["rma", copy.useInstead.replace("{action}", copy.generateRma)],
    ["something-new", null],
  ])("names the action a refusal points to (%s)", async (action, sentence) => {
    returns = [returnJson({ status: "rejected" })];
    api.submitClose.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "USE_NAMED_ACTION",
      details: { fromStatus: "rejected", toStatus: "closed", action },
    });
    await show();
    await press(block(1).getByRole("button", { name: copy.close }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(en.returnGuard.reasons.USE_NAMED_ACTION);
    if (sentence === null) expect(alert.textContent).not.toContain("something-new");
    else expect(alert.textContent).toContain(sentence);
  });
});

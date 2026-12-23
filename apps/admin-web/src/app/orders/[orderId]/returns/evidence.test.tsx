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
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
} from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/* Wave 3b-1b-3, checkpoint 6 — receive, inspect and reject on the real returns page. */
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
let current: Json;

const list = () => returnListJson({ items: [current], returnable: [returnableLine(LINE_A, 0)] });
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
const button = (name: string) => screen.getByRole("button", { name });
const heading = () =>
  screen.getByRole("heading", { name: facts.returnTitle.replace("{number}", "1") });
const lineBlock = (name: string) => within(screen.getByRole("listitem", { name }));
/** The return's own block (the create form has a note field too). */
const card = () => within(heading().closest<HTMLElement>("[data-return]")!);

const manualReceipt = {
  kind: "manual",
  actorId: "staff-1",
  receivedAt: "2026-12-02T10:00:00.000Z",
  note: null,
};
const inspected = (state: "full" | "legacy" | "review", passed: boolean | null) => ({
  state,
  passed,
  note: null,
  confirmedQuantity: state === "full" ? 2 : null,
  actorId: state === "full" ? "staff-2" : null,
  at: null,
});

function received(status: string, overrides: Json = {}): Json {
  return returnJson({
    status,
    receipt: manualReceipt,
    receiptEvidence: "recorded",
    ...overrides,
  });
}

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  current = received("package_received");
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: list() }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockResolvedValue({
    roles: ["operator"],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
});

describe("mark as received", () => {
  it("posts the note and the version, and says who marked it without calling it verified", async () => {
    current = returnJson({ status: "rma_generated" });
    api.submitMarkReceived.mockImplementation(async () => {
      current = received("package_received", { version: 4 });
      return { outcome: "ok", data: { returnId: RETURN_ID } };
    });
    const view = await show();
    fireEvent.change(card().getByLabelText(copy.receiveNoteLabel), {
      target: { value: " at the desk " },
    });
    await press(button(copy.markReceived));
    expect(await screen.findByText(copy.receivedDone)).toBeInTheDocument();
    expect(api.submitMarkReceived).toHaveBeenCalledWith(
      RETURN_ID,
      { note: "at the desk", expectedVersion: 3 },
      expect.any(String),
    );
    await act(async () => view.rerender(await page()));
    expect(view.container.textContent).toContain("Marked as received by you on");
    expect(view.container.textContent).not.toMatch(/verified/i);
    expect(screen.queryByRole("button", { name: copy.markReceived })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it.each([
    ["package_received", "legacy"],
    ["package_received", "missing"],
    ["inspection_completed", "legacy"],
    ["inspection_completed", "missing"],
  ])("offers it again for a %s return whose receipt is %s", async (status, kind) => {
    current = received(
      status,
      kind === "legacy"
        ? { receipt: { ...manualReceipt, kind: "legacy_staff_receipt" } }
        : { receipt: null, receiptEvidence: "missing" },
    );
    await show();
    expect(button(copy.markReceived)).toBeEnabled();
  });

  it.each(["package_received", "inspection_completed", "items_accepted"])(
    "does not offer it once staff recorded the receipt (%s)",
    async (status) => {
      current = received(status);
      await show();
      expect(screen.queryByRole("button", { name: copy.markReceived })).toBeNull();
    },
  );
});

describe("inspection", () => {
  const confirm = () =>
    lineBlock("Mug").getByRole("checkbox", {
      name: copy.inspectionConfirm.replace("{quantity}", "2"),
    }) as HTMLInputElement;

  it("starts unticked and sends nothing until the quantity is confirmed", async () => {
    await show();
    expect(confirm().checked).toBe(false);
    const pass = lineBlock("Mug").getByRole("button", { name: copy.inspectionPass });
    expect(pass).toBeDisabled();
    await press(pass);
    await digestsSettled();
    expect(api.submitInspection).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(0);
  });

  it.each([
    [copy.inspectionPass, true],
    [copy.inspectionFail, false],
  ])("posts %s with the line's whole quantity", async (name, passed) => {
    api.submitInspection.mockResolvedValue({ outcome: "ok", data: { returnId: RETURN_ID } });
    await show();
    fireEvent.click(confirm());
    await press(lineBlock("Mug").getByRole("button", { name }));
    expect(await screen.findByText(copy.inspectionDone)).toBeInTheDocument();
    expect(api.submitInspection).toHaveBeenCalledWith(
      RETURN_ID,
      { itemRef: LINE_A, passed, confirmedQuantity: 2, expectedVersion: 3 },
      expect.any(String),
    );
  });

  it("keeps two lines apart, each under its own pending record", async () => {
    current = received("package_received", {
      items: [returnItemJson(), returnItemJson({ orderItemRef: LINE_B, quantity: 1 })],
    });
    api.submitInspection.mockResolvedValue({ outcome: "unknown" });
    await show();
    fireEvent.click(confirm());
    await press(lineBlock("Mug").getByRole("button", { name: copy.inspectionPass }));
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    expect(lineBlock("Plate").queryByRole("alert")).toBeNull();
    expect(screen.getAllByRole("region", { name: /^An earlier attempt/ })).toHaveLength(1);
    await digestsSettled();
    expect(storage.data.size).toBe(1);
  });

  it.each(["package_received", "inspection_completed"])(
    "asks to record an old result again in %s, saying what it was",
    async (status) => {
      current = received(status, {
        items: [returnItemJson({ inspection: inspected("legacy", false) })],
      });
      await show();
      expect(lineBlock("Mug").getByText(facts.inspectionOldFailed)).toBeInTheDocument();
      expect(confirm().checked).toBe(false);
      fireEvent.click(confirm());
      expect(lineBlock("Mug").getByRole("button", { name: copy.inspectionFail })).toBeEnabled();
    },
  );

  it("asks for a missing inspection in inspection_completed too, and not for a full one", async () => {
    current = received("inspection_completed", {
      items: [
        returnItemJson(),
        returnItemJson({ orderItemRef: LINE_B, inspection: inspected("full", true) }),
      ],
    });
    await show();
    expect(confirm()).toBeInTheDocument();
    expect(lineBlock("Plate").queryByRole("checkbox")).toBeNull();
    expect(lineBlock("Plate").getByText(facts.inspectionPassed)).toBeInTheDocument();
  });

  it("explains a review without offering any action", async () => {
    current = received("inspection_completed", {
      inspectionReview: true,
      items: [
        returnItemJson({ inspection: inspected("review", null) }),
        returnItemJson({ orderItemRef: LINE_B }),
      ],
    });
    await show();
    expect(lineBlock("Mug").getByText(facts.inspectionReview)).toBeInTheDocument();
    expect(screen.getByText(facts.inspectionReviewReturn)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.inspectionPass })).toBeNull();
    expect(screen.queryByRole("button", { name: copy.inspectionFail })).toBeNull();
  });
});

describe("rejecting the inspected items", () => {
  let answer: Deferred<unknown>;
  beforeEach(() => {
    current = received("inspection_completed", {
      items: [returnItemJson({ inspection: inspected("full", false) })],
    });
    answer = deferred<unknown>();
    api.submitRejectItems.mockImplementation(() => answer.take());
  });

  const trigger = () => screen.getByRole("button", { name: copy.rejectItems });
  async function openDialog() {
    trigger().focus();
    await press(trigger());
    return screen.getByRole("dialog", { name: copy.rejectTitle });
  }
  async function sendAndWait() {
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByLabelText(copy.rejectNoteLabel), {
      target: { value: "broken" },
    });
    await press(within(dialog).getByRole("button", { name: copy.rejectItems }));
    await act(async () => answer.taken);
    return dialog;
  }

  it("is a described dialog that starts on Cancel and gives focus back", async () => {
    await show();
    const dialog = await openDialog();
    expect(dialog).toHaveAccessibleDescription(copy.rejectWarning);
    const cancel = within(dialog).getByRole("button", { name: copy.rejectCancel });
    expect(document.activeElement).toBe(cancel);
    await press(cancel);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
    await digestsSettled();
    expect(api.submitRejectItems).not.toHaveBeenCalled();
  });

  it.each([
    [
      "Cancel",
      (dialog: HTMLElement) =>
        fireEvent.click(within(dialog).getByRole("button", { name: copy.rejectCancel })),
    ],
    ["Escape", (dialog: HTMLElement) => fireEvent.keyDown(dialog, { key: "Escape" })],
  ])(
    "closes on %s while pending, sends once, and success lands on the heading",
    async (_n, leave) => {
      const view = await show();
      const dialog = await sendAndWait();
      await act(async () => {
        leave(dialog);
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      const busy = screen.getByRole("button", { name: copy.rejectingItems });
      expect(busy).toHaveAttribute("aria-disabled", "true");
      await waitFor(() => expect(document.activeElement).toBe(busy));
      await press(busy);
      expect(screen.queryByRole("dialog")).toBeNull();

      current = received("items_rejected", { version: 4 });
      const refreshed = await page();
      await act(async () => {
        answer.resolve({ outcome: "ok", data: { returnId: RETURN_ID } });
        view.rerender(refreshed);
      });
      expect(await screen.findByText(copy.rejectDone)).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(heading()));
      await digestsSettled();
      expect(api.submitRejectItems.mock.calls).toEqual([
        [RETURN_ID, { note: "broken", expectedVersion: 3 }, expect.any(String)],
      ]);
    },
  );

  it("puts focus on Dismiss when a refusal after Cancel takes the trigger away", async () => {
    const view = await show();
    const dialog = await sendAndWait();
    await press(within(dialog).getByRole("button", { name: copy.rejectCancel }));
    current = received("items_accepted", { version: 4 });
    const refreshed = await page();
    await act(async () => {
      answer.resolve({ outcome: "conflict", message: "m", code: "BUSINESS_RULE" });
      view.rerender(refreshed);
    });
    expect((await screen.findByRole("alert")).textContent).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.rejectItems })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(button(ops.dismiss)));
  });

  it.each([
    ["a success", { outcome: "ok", data: { returnId: RETURN_ID } }, "items_rejected"],
    ["a refusal", { outcome: "conflict", message: "m", code: "BUSINESS_RULE" }, "items_accepted"],
  ])("leaves focus where the person moved it, after %s", async (_n, settled, status) => {
    const view = await show();
    const dialog = await sendAndWait();
    await press(within(dialog).getByRole("button", { name: copy.rejectCancel }));
    await waitFor(() => expect(document.activeElement).toHaveTextContent(copy.rejectingItems));
    const elsewhere = screen.getByRole("link", { name: facts.back });
    elsewhere.focus();
    current = received(status, { version: 4 });
    const refreshed = await page();
    await act(async () => {
      answer.resolve(settled);
      view.rerender(refreshed);
    });
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("shows a refusal inside the open dialog and keeps the note", async () => {
    await show();
    const dialog = await sendAndWait();
    await act(async () => answer.resolve({ outcome: "forbidden" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      en.formErrors.forbidden,
    );
    expect(within(dialog).getByLabelText(copy.rejectNoteLabel)).toHaveValue("broken");
  });

  it("closes itself on success when left open, and focus goes to the heading", async () => {
    await show();
    await sendAndWait();
    await act(async () => answer.resolve({ outcome: "ok", data: { returnId: RETURN_ID } }));
    expect(await screen.findByText(copy.rejectDone)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });
});

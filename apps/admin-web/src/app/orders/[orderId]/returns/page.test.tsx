import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
 * Wave 3b-1b-3 — the returns page with its real client owners and real server actions; only the API, the session and
 * the framework are faked, and the tab's storage survives an unmount.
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
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/api/returns", () => api);
vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) =>
    ["admin", "operator", "viewer"].find((role) => roles.includes(role)),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "en" }) }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: Page } = await import("./page");

const copy = en.returnCreateForm;
const ops = en.returnOps;
const screenCopy = en.returnScreen;

type Json = Record<string, unknown>;
let storage: FakeStorage;
/** What the server holds now; every read of the page and of the actions answers it. */
let world: Json;

const emptyWorld = (overrides: Json = {}): Json =>
  returnListJson({
    items: [],
    returnable: [returnableLine(LINE_A, 2), returnableLine(LINE_B, 0, 1)],
    ...overrides,
  });

/** The server after the create went through: the new return, and what is left to return. */
function createdWorld(available: number, quantity = 1, note: string | null = null): Json {
  return emptyWorld({
    items: [
      returnJson({
        items: [returnItemJson({ quantity, reasonCode: "damaged", reasonNote: note })],
      }),
    ],
    returnable: [returnableLine(LINE_A, available), returnableLine(LINE_B, 0, 1)],
  });
}

const page = () => Page({ params: Promise.resolve({ orderId: ORDER_ID }) });

async function show() {
  const ui = await page();
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(ui);
  });
  return view;
}

type Scope = ReturnType<typeof within> | typeof screen;

const line = (name: string, scope: Scope = screen) => within(scope.getByRole("group", { name }));
/** The form's one submit: while an attempt is unsettled it reads "Send the same again". */
const createButton = (scope: Scope = screen) =>
  scope.getByRole("button", {
    name: new RegExp(`^(${copy.submit}|${ops.sendAgain})$`),
  }) as HTMLButtonElement;

function fill(
  values: { quantity?: string; reason?: string; note?: string } = {},
  scope: Scope = screen,
): void {
  const mug = line("Mug", scope);
  const box = mug.getByRole("checkbox") as HTMLInputElement;
  if (!box.checked) fireEvent.click(box);
  fireEvent.change(mug.getByLabelText(copy.quantityLabel), {
    target: { value: values.quantity ?? "1" },
  });
  fireEvent.change(mug.getByLabelText(copy.reasonCodeLabel), {
    target: { value: values.reason ?? "damaged" },
  });
  fireEvent.change(mug.getByLabelText(copy.reasonNoteLabel), {
    target: { value: values.note ?? "" },
  });
}

const press = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};

/** [body, key] of every create that reached the API. */
const creates = () => api.submitCreateReturn.mock.calls as [{ items: unknown[] }, string][];

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  world = emptyWorld();
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: world }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockResolvedValue({
    roles: ["operator"],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the create form", () => {
  it("posts the ticked lines with the reason trimmed and the note exactly, and no product", async () => {
    api.submitCreateReturn.mockImplementation(async () => {
      world = createdWorld(1, 1, "  chipped ");
      return { outcome: "ok", data: { returnId: RETURN_ID, status: "requested", replay: false } };
    });
    await show();
    fill({ reason: "  damaged  ", note: "  chipped " });
    await press(createButton());
    expect(await screen.findByText(copy.opened)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()[0]![0]).toStrictEqual({
      orderRef: ORDER_ID,
      items: [
        { orderItemRef: LINE_A, quantity: 1, reasonCode: "damaged", reasonNote: "  chipped " },
      ],
    });
    expect(storage.data.size).toBe(0);
  });

  it("keeps a line with nothing left listed, disabled, with the reason; a blocked line too", async () => {
    world = emptyWorld({
      returnable: [returnableLine(LINE_A, 2, 2, true), returnableLine(LINE_B, 0, 1)],
    });
    await show();
    expect(line("Mug").getByRole("checkbox")).toBeDisabled();
    expect(line("Mug").getByText(copy.lineBlocked)).toBeInTheDocument();
    expect(line("Plate").getByRole("checkbox")).toBeDisabled();
    expect(line("Plate").getByText(copy.nothingLeft.replace("{ordered}", "1"))).toBeInTheDocument();
    expect(screen.getByText(copy.nothingReturnable)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.submit })).toBeNull();
  });

  it("limits the quantity to what is available and shows each branch beside its field", async () => {
    await show();
    await press(createButton());
    expect(screen.getByRole("alert")).toHaveTextContent(copy.errorNothingSelected);
    expect(document.activeElement).toBe(line("Mug").getByRole("checkbox"));

    fill({ quantity: "3" });
    await press(createButton());
    const quantity = line("Mug").getByLabelText(copy.quantityLabel);
    expect(quantity).toHaveAttribute("aria-invalid", "true");
    expect(quantity).toHaveAccessibleDescription(copy.errorQuantity.replace("{max}", "2"));
    expect(document.activeElement).toBe(quantity);

    fill({ reason: "   " });
    await press(createButton());
    const reason = line("Mug").getByLabelText(copy.reasonCodeLabel);
    expect(reason).toHaveAccessibleDescription(copy.errorReason);
    expect(document.activeElement).toBe(reason);
    await digestsSettled();
    expect(creates()).toHaveLength(0);
  });

  it("is not offered to a viewer", async () => {
    mocks.readSession.mockResolvedValue({
      roles: ["viewer"],
      tenantId: "tenant-1",
      principalId: "staff-1",
    });
    await show();
    expect(screen.getByText(screenCopy.empty)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.submit })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("a create whose reply was lost", () => {
  async function loseOne(): Promise<string> {
    api.submitCreateReturn.mockResolvedValueOnce({ outcome: "unknown" });
    const view = await show();
    fill({ note: "chipped" });
    await press(createButton());
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: ops.recoveryTitle })).toBeInTheDocument();
    view.unmount();
    return creates()[0]![1];
  }

  it.each([
    ["the same capacity", 2],
    ["reduced capacity", 1],
    ["no capacity left", 0],
  ])("is shown again after a remount and sends the SAME key, with %s", async (_n, available) => {
    const key = await loseOne();
    world = createdWorld(available, 1, "chipped");
    api.submitCreateReturn.mockResolvedValue({
      outcome: "ok",
      data: { returnId: RETURN_ID, status: "requested", replay: true },
    });
    await show();
    const panel = screen.getByRole("region", { name: ops.recoveryTitle });
    expect(within(panel).getByText(ops.reenterCreate)).toBeInTheDocument();
    fill({ note: "chipped" });
    await press(createButton());
    expect(await screen.findByText(copy.openedBefore)).toBeInTheDocument();
    expect(creates()[1]![1]).toBe(key);
    expect(screen.queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
  });

  it("replays the exact body when more was asked than is now left", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    const view = await show();
    fill({ quantity: "2", note: "chipped" });
    await press(createButton());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    view.unmount();
    world = createdWorld(1, 1);
    await show();
    fill({ quantity: "2", note: "chipped" });
    await press(createButton());
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
    expect(creates()[0]![0].items).toMatchObject([{ quantity: 2 }]);
    expect(creates()[1]).toEqual(creates()[0]);
  });

  it("treats a thrown action as a lost reply: the record is kept and the form stays", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    mocks.revalidatePath.mockImplementation(() => {
      throw new Error("the response never arrived");
    });
    await show();
    fill();
    await press(createButton());
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: ops.recoveryTitle })).toBeInTheDocument();
    await digestsSettled();
    expect(onlyRecord(storage).key).toBe(creates()[0]![1]);
    expect(createButton()).toBeEnabled();
  });

  it("says when what was re-entered does not match, and sends nothing", async () => {
    await loseOne();
    await show();
    fill({ note: "something else" });
    await press(createButton());
    expect(await screen.findByText(ops.mismatch)).toBeInTheDocument();
    await press(createButton());
    expect(await screen.findByText(ops.mismatch)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });

  it("starts over only through a dialog that explains the risk, and then mints a new key", async () => {
    const key = await loseOne();
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await show();
    const startOver = () => screen.getByRole("button", { name: ops.startOver });
    await press(startOver());
    let dialog = await screen.findByRole("dialog", { name: ops.startOverTitle });
    expect(within(dialog).getByText(ops.discardWarning)).toBeInTheDocument();
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: ops.cancel }));
    await press(within(dialog).getByRole("button", { name: ops.cancel }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await digestsSettled();
    expect(onlyRecord(storage).key).toBe(key);
    await waitFor(() => expect(document.activeElement).toBe(startOver()));

    await press(startOver());
    dialog = await screen.findByRole("dialog", { name: ops.startOverTitle });
    await press(within(dialog).getByRole("button", { name: ops.startOver }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: copy.title })),
    );

    fill({ note: "other" });
    await press(createButton());
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    expect(creates()[1]![1]).not.toBe(key);
  });

  it("never mints a new key for Send the same again once the saved attempt is gone", async () => {
    await loseOne();
    await show();
    fill({ note: "chipped" });
    // an earlier owner of this tab has since had its answer and settled the slot
    storage.clear();
    await press(createButton());
    expect(await screen.findByText(ops.settledElsewhere)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
    await digestsSettled();
    expect(creates()).toHaveLength(1);
    expect(storage.data.size).toBe(0);
  });

  it.each([ops.startOver, ops.checkAgain])(
    "keeps the panel when storage fails at %s, and says so",
    async (name) => {
      await loseOne();
      await show();
      await press(screen.getByRole("button", { name }));
      storage.broken = true;
      const dialog = screen.queryByRole("dialog");
      await press(
        dialog
          ? within(dialog).getByRole("button", { name: ops.startOver })
          : screen.getByRole("button", { name }),
      );
      expect(await screen.findByText(ops.storage)).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("region", { name: ops.recoveryTitle })).toBeInTheDocument();
      await digestsSettled();
      expect(storage.data.size).toBe(1);
    },
  );

  it("asks again when the attempt changed while the dialog was open", async () => {
    await loseOne();
    await show();
    await press(screen.getByRole("button", { name: ops.startOver }));
    const dialog = await screen.findByRole("dialog", { name: ops.startOverTitle });
    // another start of the same key, from another owner of this tab
    const [slot, raw] = [...storage.data.entries()][0]!;
    const record = JSON.parse(raw) as { starts: number };
    storage.setItem(slot, JSON.stringify({ ...record, starts: record.starts + 1 }));
    await press(within(dialog).getByRole("button", { name: ops.startOver }));
    expect(within(dialog).getByText(ops.changed)).toBeInTheDocument();
    await digestsSettled();
    expect(storage.data.size).toBe(1);
    await press(within(dialog).getByRole("button", { name: ops.startOver }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
  });

  it("offers the check-then-discard even when the order can no longer take a return", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"status":"ok"}'));
    await loseOne();
    world = emptyWorld({
      createRefusal: "RETURN_ORDER_NOT_SHIPPED",
      returnable: [returnableLine(LINE_A, 0), returnableLine(LINE_B, 0, 1)],
    });
    await show();
    const panel = screen.getByRole("region", { name: ops.recoveryTitle });
    expect(within(panel).getByRole("button", { name: ops.checkAgain })).toBeEnabled();
    expect(within(panel).getByRole("button", { name: ops.startOver })).toBeEnabled();
    await press(within(panel).getByRole("button", { name: ops.checkAgain }));
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    await digestsSettled();
    expect(storage.data.size).toBe(1);
  });
});

describe("an unreadable saved attempt", () => {
  const slot = `morbeh.returns.pending.v1:${JSON.stringify([
    "tenant-1",
    "staff-1",
    ORDER_ID,
    null,
    "create",
    null,
  ])}`;

  it("is shown without its text, sends nothing, and is given up only by a person", async () => {
    storage.setItem(slot, "{garbled private words");
    const view = await show();
    const panel = screen.getByRole("region", { name: ops.recoveryTitle });
    expect(panel).toHaveTextContent(ops.recoveryUnreadable.replace("{what}", ops.what.create));
    expect(within(panel).queryByRole("button", { name: ops.sendAgain })).toBeNull();
    expect(view.container.textContent).not.toContain("garbled");
    expect(document.body.textContent).not.toContain("garbled");
    fill();
    expect(createButton()).toBeDisabled();
    fireEvent.submit(createButton().closest("form")!);
    await digestsSettled();
    expect(creates()).toHaveLength(0);
    expect(storage.data.get(slot)).toBe("{garbled private words");

    await press(screen.getByRole("button", { name: ops.startOver }));
    const dialog = await screen.findByRole("dialog");
    expect(document.body.innerHTML).not.toContain("garbled");
    await press(within(dialog).getByRole("button", { name: ops.startOver }));
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    expect(screen.queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
  });
});

const CAPACITY = { outcome: "conflict", message: "m", code: "RETURN_QUANTITY_EXCEEDED" };

describe("two owners overlapping on one create", () => {
  it.each([
    ["first", 0],
    ["second", 1],
  ])("keeps the key and shows the panel when the %s owner is refused first", async (_n, early) => {
    const answers = [deferred<unknown>(), deferred<unknown>()];
    api.submitCreateReturn
      .mockImplementationOnce(() => answers[0]!.take())
      .mockImplementationOnce(() => answers[1]!.take());
    const views = [await show(), await show()];
    const owners = views.map((view) => within(view.container));
    for (const [index, owner] of owners.entries()) {
      fill({}, owner);
      await press(createButton(owner));
      await act(async () => answers[index]!.taken);
    }
    const { key, starts } = onlyRecord(storage);
    expect(starts).toBe(2);
    await digestsSettled();
    expect(creates().map((call) => call[1])).toEqual([key, key]);

    for (const index of [early, 1 - early]) {
      await act(async () => answers[index]!.resolve(CAPACITY));
      const owner = owners[index]!;
      const alert = await owner.findByRole("alert");
      expect(alert.textContent).toContain(en.returnGuard.createUnconfirmed);
      expect(alert.textContent).not.toMatch(/nothing was changed/i);
      expect(owner.getByRole("region", { name: ops.recoveryTitle })).toBeInTheDocument();
      await digestsSettled();
      expect(onlyRecord(storage).key).toBe(key);
    }
  });
});

describe("one create at a time", () => {
  it("sends one request for a double click, and for Enter followed by a click", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    await show();
    fill();
    const button = createButton();
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(1);

    const form = button.closest("form")!;
    await act(async () => {
      fireEvent.submit(form);
      fireEvent.click(createButton());
    });
    expect(
      await screen.findByText(en.returnGuard.createUnconfirmed, { exact: false }),
    ).toBeInTheDocument();
    await digestsSettled();
    expect(creates()).toHaveLength(2);
  });

  it("sends one request for Enter on the focused button, pressed twice", async () => {
    const answer = deferred<unknown>();
    api.submitCreateReturn.mockImplementation(() => answer.take());
    await show();
    fill();
    const submit = createButton();
    submit.focus();
    expect(document.activeElement).toBe(submit);
    await act(async () => {
      for (let press = 0; press < 2; press += 1) {
        // what a browser does with Enter on a focused button
        if (fireEvent.keyDown(document.activeElement!, { key: "Enter" })) fireEvent.click(submit);
      }
    });
    await act(async () => answer.taken);
    await act(async () => answer.resolve({ outcome: "unknown" }));
    await digestsSettled();
    expect(creates()).toHaveLength(1);
  });

  it("after a refusal, the second submit carries the edited values under a new key", async () => {
    api.submitCreateReturn.mockResolvedValueOnce(CAPACITY);
    await show();
    fill({ quantity: "2" });
    await press(createButton());
    expect(
      await screen.findByText(en.returnGuard.codes.RETURN_QUANTITY_EXCEEDED),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
    // the refusal keeps the draft
    expect(line("Mug").getByLabelText(copy.quantityLabel)).toHaveValue(2);

    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    fireEvent.change(line("Mug").getByLabelText(copy.quantityLabel), { target: { value: "1" } });
    await press(createButton());
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    const [first, second] = creates();
    expect(first![0].items).toMatchObject([{ quantity: 2 }]);
    expect(second![0].items).toMatchObject([{ quantity: 1 }]);
    expect(second![1]).not.toBe(first![1]);
    await digestsSettled();
    expect(onlyRecord(storage).key).toBe(second![1]);
  });

  it("says a plain denial alone, with no earlier attempt, and a neutral panel for the kept key", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "forbidden" });
    await show();
    fill();
    await press(createButton());
    expect((await screen.findByRole("alert")).textContent).toContain(en.formErrors.forbidden);
    expect(screen.queryByText(en.returnGuard.createUnconfirmed, { exact: false })).toBeNull();
    expect(screen.getByRole("region", { name: ops.deniedTitle })).toHaveTextContent(
      ops.recoveryDenied.replace("{what}", ops.what.create),
    );
  });

  it("links the return a reused key created only when that return is on this order", async () => {
    world = createdWorld(1);
    const conflict = (returnId: string) => ({
      outcome: "conflict",
      message: "m",
      code: "RETURN_SUBMISSION_CONFLICT",
      details: { returnId },
    });
    api.submitCreateReturn.mockResolvedValueOnce(conflict(RETURN_ID));
    await show();
    fill();
    await press(createButton());
    expect(await screen.findByRole("link", { name: copy.seeReturn })).toHaveAttribute(
      "href",
      `#return-${RETURN_ID}-heading`,
    );
    api.submitCreateReturn.mockResolvedValue(conflict(OTHER_RETURN_ID));
    fill({ quantity: "1", reason: "wrong" });
    await press(screen.getByRole("button", { name: ops.startOver }));
    const dialog = await screen.findByRole("dialog");
    await press(within(dialog).getByRole("button", { name: ops.startOver }));
    await press(createButton());
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: copy.seeReturn })).toBeNull();
  });

  it("dismisses a refusal only on Dismiss, and puts focus on the heading", async () => {
    api.submitCreateReturn.mockResolvedValue(CAPACITY);
    await show();
    fill();
    await press(createButton());
    const alert = await screen.findByRole("alert");
    fill({ reason: "other" });
    expect(alert).toBeInTheDocument();
    await press(screen.getByRole("button", { name: ops.dismiss }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: copy.title }));
  });
});

describe("a success that takes the eligibility away", () => {
  it("keeps the message and puts focus on the stable heading, never on the body", async () => {
    const answer = deferred<unknown>();
    api.submitCreateReturn.mockImplementation(() => answer.take());
    const view = await show();
    fill({ quantity: "2" });
    createButton().focus();
    await press(createButton());
    await act(async () => answer.taken);
    world = createdWorld(0, 2);
    const refreshed = await page();
    await act(async () => {
      answer.resolve({
        outcome: "ok",
        data: { returnId: RETURN_ID, status: "requested", replay: false },
      });
      view.rerender(refreshed);
    });
    expect(await screen.findByText(copy.opened)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.submit })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: copy.title }));
    expect(document.activeElement).not.toBe(document.body);
  });

  it("keeps the owner and its refusal through a refresh whose read fails", async () => {
    const answer = deferred<unknown>();
    api.submitCreateReturn.mockImplementation(() => answer.take());
    const view = await show();
    fill();
    await press(createButton());
    await act(async () => answer.taken);
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "error", message: "x" });
    const refreshed = await page();
    await act(async () => {
      answer.resolve(CAPACITY);
      view.rerender(refreshed);
    });
    expect(
      await screen.findByText(en.returnGuard.codes.RETURN_QUANTITY_EXCEEDED),
    ).toBeInTheDocument();
    expect(screen.getByText(screenCopy.unavailable)).toBeInTheDocument();
    expect(line("Mug").getByLabelText(copy.quantityLabel)).toHaveValue(1);
    expect(createButton()).toBeDisabled();
  });
});

describe("when the attempt cannot be remembered, nothing is sent", () => {
  it.each([
    ["tenant", { principalId: "staff-1", tenantId: undefined }],
    ["principal", { principalId: "", tenantId: "tenant-1" }],
  ])("a session without a %s turns changes off with a message", async (_n, identity) => {
    mocks.readSession.mockResolvedValue({ roles: ["operator"], ...identity });
    await show();
    expect(screen.getByRole("alert")).toHaveTextContent(screenCopy.identityMissing);
    fill();
    expect(createButton()).toBeDisabled();
    await act(async () => {
      fireEvent.submit(createButton().closest("form")!);
    });
    await digestsSettled();
    expect(creates()).toHaveLength(0);
    expect(storage.data.size).toBe(0);
  });

  it("a storage that throws is said out loud", async () => {
    storage.broken = true;
    await show();
    expect(screen.getByRole("alert")).toHaveTextContent(ops.storage);
    fill();
    await act(async () => {
      fireEvent.submit(createButton().closest("form")!);
    });
    await digestsSettled();
    expect(creates()).toHaveLength(0);
  });

  it("a browser that cannot fingerprint is said out loud", async () => {
    vi.spyOn(globalThis.crypto.subtle, "digest").mockRejectedValue(new Error("no"));
    await show();
    fill();
    await press(createButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(ops.storage);
    await digestsSettled();
    expect(creates()).toHaveLength(0);
    expect(storage.data.size).toBe(0);
  });
});

describe("the states of the list", () => {
  const texts = [
    screenCopy.unreadable,
    screenCopy.blocked,
    screenCopy.createRefused,
    screenCopy.unavailable,
    screenCopy.empty,
  ];
  const shown = () => texts.filter((text) => screen.queryByText(text) !== null);

  it("are five different sentences", () => {
    expect(new Set(texts).size).toBe(5);
  });

  it.each([
    ["no returns", {}, [screenCopy.empty]],
    [
      'an unreadable return (never "no returns")',
      { unreadable: [{ returnId: OTHER_RETURN_ID, orderRef: ORDER_ID }] },
      [screenCopy.unreadable],
    ],
    [
      "a blocked order",
      {
        items: [returnJson()],
        blocked: { code: "RETURN_REVIEW_REQUIRED", reasons: [] },
      },
      [screenCopy.blocked],
    ],
    [
      "an order that cannot take a return",
      { items: [returnJson()], createRefusal: "RETURN_ORDER_NOT_SHIPPED" },
      [screenCopy.createRefused],
    ],
  ])("shows %s as its own state", async (_n, overrides, expected) => {
    world = emptyWorld(overrides);
    await show();
    expect(shown()).toEqual(expected);
  });

  it("shows a failed read as unavailable, with nothing to start", async () => {
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "error", message: "x" });
    await show();
    expect(shown()).toEqual([screenCopy.unavailable]);
    expect(screen.queryByRole("button", { name: copy.submit })).toBeNull();
  });

  it("lists every return, oldest first", async () => {
    world = emptyWorld({
      items: [
        returnJson({ rmaNumber: "RMA-1" }),
        returnJson({ id: OTHER_RETURN_ID, rmaNumber: "RMA-2" }),
      ],
    });
    await show();
    const headings = screen
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual([
      screenCopy.returnTitle.replace("{number}", "1"),
      screenCopy.returnTitle.replace("{number}", "2"),
      copy.title,
    ]);
    expect(screen.getByText("RMA-1")).toBeInTheDocument();
    expect(screen.getByText("RMA-2")).toBeInTheDocument();
  });

  it("an old API is a read-only view with one update note", async () => {
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "legacy" });
    api.fetchReturnByOrder.mockResolvedValue({
      outcome: "ok",
      returnRequest: returnJson({ rmaNumber: "RMA-9" }),
    });
    await show();
    expect(screen.getAllByText(screenCopy.legacy)).toHaveLength(1);
    expect(screen.getByText("RMA-9")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: copy.submit })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  deferred,
  holdDigest,
  installStorage,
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
 * T4b-1 fix round 1 — who the screen belongs to, and how long an operation's owner lives: a change of identity starts
 * over, facts are checked again before anything is taken or posted, and losing a permission or a row hides controls
 * without forgetting what is outstanding.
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
const facts = en.returnScreen;
const ops = en.returnOps;
const guard = en.returnGuard;

type Json = Record<string, unknown>;
let storage: FakeStorage;
let items: Json[];
let unreadable: string[];
let failing: boolean;
let who: { roles: string[]; tenantId: string | null; principalId: string | null };

const list = () =>
  returnListJson({
    items,
    unreadable: unreadable.map((returnId) => ({ returnId })),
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
type View = Awaited<ReturnType<typeof show>>;
const refresh = async (view: View) => {
  const ui = await page();
  await act(async () => view.rerender(ui));
};

const press = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const missing = (name: string) => screen.queryByRole("button", { name });
const heading = (number: number) =>
  screen.queryByRole("heading", { name: facts.returnTitle.replace("{number}", String(number)) });
const card = (number: number) => within(heading(number)!.closest<HTMLElement>("[data-return]")!);
const panel = () => screen.getByRole("region", { name: ops.recoveryTitle });
const panelButtons = () =>
  within(panel())
    .getAllByRole("button")
    .map((b) => b.textContent);
const note = () => card(1).getByLabelText(life.decisionNoteLabel) as HTMLInputElement;
const mug = () => within(screen.getByRole("group", { name: /^Mug/ }));
function fill(noteText = "") {
  fireEvent.click(mug().getByRole("checkbox"));
  fireEvent.change(mug().getByLabelText(copy.reasonCodeLabel), { target: { value: "damaged" } });
  fireEvent.change(mug().getByLabelText(copy.reasonNoteLabel), { target: { value: noteText } });
}
const createCard = () => screen.queryByRole("heading", { name: copy.title });

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  items = [returnJson()];
  unreadable = [];
  failing = false;
  who = { roles: ["operator"], tenantId: "tenant-1", principalId: "staff-1" };
  api.fetchReturnsByOrder.mockImplementation(async () =>
    failing ? { outcome: "error" } : { outcome: "ok", list: list() },
  );
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  mocks.readSession.mockImplementation(async () => who);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a change of identity starts the screen over (blocker 3)", () => {
  it.each([
    ["principal", { principalId: "staff-2" }],
    ["tenant", { tenantId: "tenant-2" }],
    ["missing principal", { principalId: null }],
  ])("shows no draft of the previous %s", async (_n, change) => {
    const view = await show();
    fireEvent.change(note(), { target: { value: "private to staff-1" } });
    fill("also private");
    who = { ...who, ...change };
    await refresh(view);
    expect(note().value).toBe("");
    expect((mug().getByLabelText(copy.reasonNoteLabel) as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain("private");
  });

  it("does not keep the previous identity's list when the read fails", async () => {
    const view = await show();
    who = { ...who, principalId: "staff-2" };
    failing = true;
    await refresh(view);
    expect(heading(1)).toBeNull();
    expect(screen.getByText(facts.unavailable)).toBeInTheDocument();
  });

  it.each([
    ["principal", { principalId: "staff-2" }],
    ["tenant", { tenantId: "tenant-2" }],
  ])("sends nothing and saves nothing when the %s changes during the digest", async (_n, next) => {
    const view = await show();
    const digest = holdDigest();
    await press(button(life.approve));
    await act(async () => digest.held);
    const writes = vi.spyOn(storage, "setItem");
    who = { ...who, ...next };
    await refresh(view);
    await act(async () => digest.release());
    await digestsSettled();
    expect(writes).not.toHaveBeenCalled();
    expect(api.submitDecision).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("settles an answer that arrives after the switch, and shows the new person nothing", async () => {
    const answer = deferred<unknown>();
    api.submitDecision.mockImplementation(() => answer.take());
    const view = await show();
    await press(button(life.approve));
    await act(async () => answer.taken);
    who = { ...who, principalId: "staff-2" };
    await refresh(view);
    await act(async () => answer.resolve({ outcome: "ok", data: { returnId: RETURN_ID } }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    expect(button(life.approve)).toBeEnabled();
  });

  it("sends nothing when the screen is left during the digest", async () => {
    const view = await show();
    const digest = holdDigest();
    await press(button(life.approve));
    await act(async () => digest.held);
    view.unmount();
    const writes = vi.spyOn(storage, "setItem");
    await act(async () => digest.release());
    await digestsSettled();
    expect(writes).not.toHaveBeenCalled();
    expect(api.submitDecision).not.toHaveBeenCalled();
  });
});

describe("the facts are checked again before anything is taken or posted (blocker 3)", () => {
  it.each([
    ["the role is lowered", () => void (who = { ...who, roles: ["viewer"] })],
    ["the version moves", () => void (items = [returnJson({ version: 4 })])],
    ["the read fails", () => void (failing = true)],
    ["the return leaves the list", () => void (items = [])],
  ])("nothing is sent when %s during the digest", async (_n, change) => {
    const view = await show();
    const digest = holdDigest();
    await press(button(life.approve));
    await act(async () => digest.held);
    change();
    await refresh(view);
    const writes = vi.spyOn(storage, "setItem");
    await act(async () => digest.release());
    expect(await screen.findByText(ops.factsChanged)).toBeInTheDocument();
    await digestsSettled();
    expect(writes).not.toHaveBeenCalled();
    expect(api.submitDecision).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(0);
  });

  it("nothing is posted when the role is lowered as the slot is taken", async () => {
    const view = await show();
    who = { ...who, roles: ["viewer"] };
    const lowered = await page();
    const setItem = storage.setItem;
    let once = false;
    storage.setItem = (key, value) => {
      setItem(key, value);
      if (once) return;
      once = true;
      act(() => view.rerender(lowered));
    };
    // not inside an act: the take happens after the digest, and the wait below must see it as it lands
    fireEvent.click(button(life.approve));
    expect(await screen.findByText(ops.factsChanged)).toBeInTheDocument();
    expect(once).toBe(true);
    await digestsSettled();
    expect(api.submitDecision).not.toHaveBeenCalled();
    expect(storage.data.size).toBe(0);
  });
});

describe("losing a permission hides controls and forgets nothing (blocker 4)", () => {
  it("keeps a pending create's owner, shows its result, and restores the draft", async () => {
    const answer = deferred<unknown>();
    api.submitCreateReturn.mockImplementation(() => answer.take());
    const view = await show();
    fill("kept words");
    await press(screen.getByRole("button", { name: copy.submit }));
    await act(async () => answer.taken);
    who = { ...who, roles: ["viewer"] };
    await refresh(view);
    await act(async () => answer.resolve({ outcome: "unknown" }));
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    expect(panelButtons()).toEqual([ops.checkAgain, ops.startOver]);
    expect(screen.queryByRole("group", { name: /^Mug/ })).toBeNull();
    expect(missing(ops.sendAgain)).toBeNull();
    who = { ...who, roles: ["operator"] };
    await refresh(view);
    expect((mug().getByLabelText(copy.reasonNoteLabel) as HTMLInputElement).value).toBe(
      "kept words",
    );
    expect(button(ops.sendAgain)).toBeEnabled();
  });

  it("shows a viewer nothing of the create form when nothing is outstanding", async () => {
    who = { ...who, roles: ["viewer"] };
    await show();
    expect(createCard()).toBeNull();
  });

  it("puts focus on the page's heading after a discard that leaves no create card", async () => {
    api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
    const view = await show();
    fill();
    await press(screen.getByRole("button", { name: copy.submit }));
    // the role is lowered only once the create has left and been answered: before that it is not sent at all
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    who = { ...who, roles: ["viewer"] };
    await refresh(view);
    await press(button(ops.startOver));
    const dialog = await screen.findByRole("dialog", { name: ops.startOverTitle });
    await press(within(dialog).getByRole("button", { name: ops.startOver }));
    expect(createCard()).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { level: 1, name: facts.title }),
      ),
    );
  });

  it.each([
    ["rejecting items", "inspection_completed", () => life.rejectItems, () => life.rejectTitle],
    ["rejecting a return", "requested", () => life.reject, () => life.rejectReturnTitle],
  ] as [string, string, () => string, () => string][])(
    "does not reopen the dialog for %s that was open when the role was lowered",
    async (_n, status, trigger, title) => {
      items = [returnJson({ status })];
      const view = await show();
      await press(button(trigger()));
      expect(screen.getByRole("dialog", { name: title() })).toBeInTheDocument();
      who = { ...who, roles: ["viewer"] };
      await refresh(view);
      expect(screen.queryByRole("dialog")).toBeNull();
      who = { ...who, roles: ["operator"] };
      await refresh(view);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(button(trigger())).toBeEnabled();
    },
  );
});

describe("a return that leaves the readable list (blocker 4)", () => {
  async function loseDecision() {
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    items = [returnJson(), returnJson({ id: OTHER_RETURN_ID })];
    const view = await show();
    await press(card(1).getByRole("button", { name: life.approve }));
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    return view;
  }

  it.each([
    ["unreadable", () => void (unreadable = [RETURN_ID])],
    ["absent", () => undefined],
  ])("keeps its card while something is outstanding when it is %s", async (_n, also) => {
    const view = await loseDecision();
    items = [returnJson({ id: OTHER_RETURN_ID })];
    also();
    await refresh(view);
    const gone = card(1);
    expect(gone.getByText(facts.goneNow)).toBeInTheDocument();
    expect(gone.getByText(guard.unknownResult)).toBeInTheDocument();
    expect(panelButtons()).toEqual([ops.checkAgain, ops.forget]);
    expect(gone.queryByRole("button", { name: life.approve })).toBeNull();
    expect(gone.queryByRole("list")).toBeNull();
    expect(card(1).queryByText("damaged")).toBeNull();
    expect(heading(2)).toBeInTheDocument();
  });

  it("shows the answer of a request that was still out, then lets the card go", async () => {
    const answer = deferred<unknown>();
    api.submitDecision.mockImplementation(() => answer.take());
    const view = await show();
    await press(button(life.approve));
    await act(async () => answer.taken);
    items = [];
    await refresh(view);
    expect(card(1).getByText(facts.goneNow)).toBeInTheDocument();
    await act(async () => answer.resolve({ outcome: "ok", data: { returnId: RETURN_ID } }));
    expect(await screen.findByText(life.approvedDone)).toBeInTheDocument();
    await press(button(ops.dismiss));
    expect(heading(1)).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("gives up the card with the discard, and focus does not fall to the body", async () => {
    const view = await loseDecision();
    items = [returnJson({ id: OTHER_RETURN_ID })];
    await refresh(view);
    await press(card(1).getByRole("button", { name: ops.dismiss }));
    await press(button(ops.forget));
    const dialog = await screen.findByRole("dialog", { name: ops.forgetTitle });
    await press(within(dialog).getByRole("button", { name: ops.forget }));
    expect(heading(1)).toBeNull();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it("drops a row with nothing outstanding at once", async () => {
    const view = await show();
    items = [];
    await refresh(view);
    expect(heading(1)).toBeNull();
  });

  it("brings the facts and the way to send back when the row is readable again", async () => {
    const view = await loseDecision();
    items = [returnJson({ id: OTHER_RETURN_ID })];
    await refresh(view);
    items = [returnJson(), returnJson({ id: OTHER_RETURN_ID })];
    await refresh(view);
    expect(card(1).queryByText(facts.goneNow)).toBeNull();
    expect(card(1).getByRole("button", { name: life.approve })).toBeEnabled();
  });
});

describe("a stale screen starts and links nothing (blocker 4)", () => {
  it("keeps the panel through a failed refresh, and sends again once the facts are back", async () => {
    api.submitDecision.mockResolvedValue({ outcome: "unknown" });
    const view = await show();
    await press(button(life.approve));
    expect(await screen.findByText(guard.unknownResult)).toBeInTheDocument();
    failing = true;
    await refresh(view);
    expect(panelButtons()).toEqual([ops.checkAgain, ops.forget]);
    expect(button(life.approve)).toBeDisabled();
    expect(panel()).not.toHaveTextContent(ops.reenter);
    failing = false;
    await refresh(view);
    expect(button(life.approve)).toBeEnabled();
    expect(panel()).toHaveTextContent(ops.reenter);
  });

  it("links a return only from a read that succeeded", async () => {
    api.submitCreateReturn.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "RETURN_SUBMISSION_CONFLICT",
      details: { returnId: RETURN_ID },
    });
    items = [returnJson({ items: [returnItemJson({ quantity: 1 })] })];
    const view = await show();
    fill();
    await press(screen.getByRole("button", { name: copy.submit }));
    expect(await screen.findByRole("link", { name: copy.seeReturn })).toBeInTheDocument();
    failing = true;
    await refresh(view);
    expect(screen.queryByRole("link", { name: copy.seeReturn })).toBeNull();
  });
});

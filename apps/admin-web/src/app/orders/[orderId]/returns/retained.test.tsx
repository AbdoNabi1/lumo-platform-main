import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  deferred,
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
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

/*
 * T4b-1 fix round 2 — R4: a kept card shows no stored fact and focus never falls to the body. M2: a plain denial names
 * no earlier attempt, on the page or in the dialog.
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
  locale: "en",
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
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: mocks.locale }) }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: Page } = await import("./page");

const copy = en.returnCreateForm;
const life = en.returnLifecycle;
const facts = en.returnScreen;
const ops = en.returnOps;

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
/** A press by someone whose focus is on the control. */
const pressFocused = async (element: HTMLElement) => {
  element.focus();
  expect(document.activeElement).toBe(element);
  await press(element);
};
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const title = () => screen.getByRole("heading", { level: 1, name: facts.title });
const returnHeading = (number: number) =>
  screen.queryByRole("heading", { name: facts.returnTitle.replace("{number}", String(number)) });
const card = (number: number) => returnHeading(number)!.closest<HTMLElement>("[data-return]")!;

function fill(t: Dictionary = en) {
  const mug = within(screen.getByRole("group", { name: /^Mug/ }));
  fireEvent.click(mug.getByRole("checkbox"));
  fireEvent.change(mug.getByLabelText(t.returnCreateForm.quantityLabel), {
    target: { value: "1" },
  });
  fireEvent.change(mug.getByLabelText(t.returnCreateForm.reasonCodeLabel), {
    target: { value: "damaged" },
  });
}

const received = (overrides: Json = {}): Json =>
  returnJson({
    status: "package_received",
    receipt: {
      kind: "manual",
      actorId: "staff-1",
      receivedAt: "2026-12-02T10:00:00.000Z",
      note: null,
    },
    receiptEvidence: "recorded",
    items: [returnItemJson(), returnItemJson({ orderItemRef: LINE_B, quantity: 1 })],
    ...overrides,
  });

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  storage = installStorage();
  items = [returnJson(), returnJson({ id: OTHER_RETURN_ID })];
  role = "operator";
  mocks.locale = "en";
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: list() }));
  api.submitDecision.mockResolvedValue({ outcome: "unknown" });
  api.submitCreateReturn.mockResolvedValue({ outcome: "unknown" });
  api.submitInspection.mockResolvedValue({ outcome: "unknown" });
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

async function loseDecision() {
  const view = await show();
  await press(within(card(1)).getByRole("button", { name: life.approve }));
  expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
  return view;
}
const withoutFirst = () => void (items = [returnJson({ id: OTHER_RETURN_ID })]);
const lineBlock = (name: RegExp) => within(screen.getByRole("listitem", { name }));
async function pressPass(name: RegExp) {
  const line = lineBlock(name);
  fireEvent.click(line.getByRole("checkbox"));
  await press(line.getByRole("button", { name: life.inspectionPass }));
}

describe("a kept card shows no stored fact (R4)", () => {
  function expectNoFacts(kept: HTMLElement, names: readonly string[]) {
    expect(within(kept).queryByRole("list")).toBeNull();
    expect(within(kept).queryByRole("listitem")).toBeNull();
    for (const fact of names) expect(kept.textContent).not.toContain(fact);
  }

  it("shows no line, name or quantity of the return", async () => {
    const view = await loseDecision();
    withoutFirst();
    await refresh(view);
    const kept = card(1);
    expect(within(kept).getByText(facts.goneNow)).toBeInTheDocument();
    expectNoFacts(kept, ["Mug", "×", "damaged"]);
  });

  it("names only the line its own unsettled work is about", async () => {
    items = [received()];
    const view = await show();
    await pressPass(/^Mug/);
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    items = [];
    await refresh(view);
    const kept = card(1);
    expectNoFacts(kept, ["Plate", "damaged"]);
    expect(
      within(kept).getByRole("region", { name: `${ops.recoveryTitle}: Mug × 2` }),
    ).toBeInTheDocument();
    expect(within(kept).getByRole("alert")).toHaveTextContent("Mug × 2");
  });

  it("keeps each line's owner while the card is kept and after the row is back", async () => {
    const answer = deferred<unknown>();
    api.submitInspection.mockImplementation(() => answer.take());
    items = [received()];
    const view = await show();
    fireEvent.change(lineBlock(/^Mug/).getByLabelText(life.inspectionNoteLabel), {
      target: { value: "kept words" },
    });
    await pressPass(/^Mug/);
    await act(async () => answer.taken);
    items = [];
    await refresh(view);
    await act(async () => answer.resolve({ outcome: "unknown" }));
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    items = [received()];
    await refresh(view);
    expect(screen.getByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    expect(lineBlock(/^Mug/).getByLabelText(life.inspectionNoteLabel)).toHaveValue("kept words");
  });
});

describe("focus never falls to the body (R4)", () => {
  const checkAgain = () => pressFocused(button(ops.checkAgain));

  it("goes to the return's heading when Check again finds nothing saved", async () => {
    await loseDecision();
    storage.clear();
    await checkAgain();
    expect(screen.queryByRole("region", { name: ops.recoveryTitle })).toBeNull();
    expect(document.activeElement).toBe(returnHeading(1));
  });

  it("goes to the page title when Check again lets the kept card go", async () => {
    const view = await loseDecision();
    withoutFirst();
    await refresh(view);
    await press(button(ops.dismiss));
    storage.clear();
    await checkAgain();
    expect(returnHeading(1)).toBeNull();
    expect(document.activeElement).toBe(title());
  });

  it("goes to the page title when Check again lets the viewer's create card go", async () => {
    const view = await show();
    fill();
    await press(button(copy.submit));
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    role = "viewer";
    await refresh(view);
    await press(button(ops.dismiss));
    storage.clear();
    await checkAgain();
    expect(screen.queryByRole("heading", { name: copy.title })).toBeNull();
    expect(document.activeElement).toBe(title());
  });

  it("goes to the heading when Check again clears a proven record", async () => {
    api.submitCreateReturn.mockImplementationOnce(async () => {
      storage.failing.add("removeItem");
      items = [returnJson({ items: [returnItemJson({ quantity: 1, reasonNote: null })] })];
      return { outcome: "ok", data: { returnId: RETURN_ID, status: "requested", replay: false } };
    });
    await show();
    fill();
    await press(button(copy.submit));
    expect(await screen.findByText(copy.opened)).toBeInTheDocument();
    storage.failing.clear();
    await checkAgain();
    expect(screen.queryByRole("region", { name: ops.provenTitle })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: copy.title }));
  });

  it("stays on the button while there is still something to check", async () => {
    await loseDecision();
    const check = button(ops.checkAgain);
    await checkAgain();
    expect(document.activeElement).toBe(check);
  });

  it("goes to the page title when a viewer dismisses a refusal and the create card goes", async () => {
    api.submitCreateReturn.mockResolvedValue({
      outcome: "conflict",
      message: "m",
      code: "RETURN_QUANTITY_EXCEEDED",
    });
    const view = await show();
    fill();
    await press(button(copy.submit));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    role = "viewer";
    await refresh(view);
    await pressFocused(button(ops.dismiss));
    expect(screen.queryByRole("heading", { name: copy.title })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(title()));
  });
});

describe.each([
  ["en", en, /earlier|may still finish/i],
  ["ar", ar, /قديمة|اللي فات|ممكن لسه يخلص/],
] as [string, Dictionary, RegExp][])(
  "a plain denial names no earlier attempt, in %s (M2)",
  (locale, t, claim) => {
    const words = t.returnOps;
    const DENIED = { outcome: "forbidden" };
    /** Attribute values too: a region's accessible name, and the dialog in its portal. */
    const noClaim = () => expect(document.body.innerHTML).not.toMatch(claim);
    const saved = (suffix = "") =>
      screen.getByRole("region", { name: `${words.deniedTitle}${suffix}` });
    const submit = () => button(t.returnCreateForm.submit);

    async function deniedCreate() {
      mocks.locale = locale;
      api.submitCreateReturn.mockResolvedValue(DENIED);
      const view = await show();
      fill(t);
      await press(submit());
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      return view;
    }

    it("titles the saved request neutrally, before and after a reload", async () => {
      const view = await deniedCreate();
      expect(within(saved()).getByText(words.deniedTitle)).toBeInTheDocument();
      noClaim();
      view.unmount();
      await show();
      expect(saved()).toBeInTheDocument();
      noClaim();
    });

    it("says the entry differs without naming an earlier attempt", async () => {
      await deniedCreate();
      const mug = within(screen.getByRole("group", { name: /^Mug/ }));
      fireEvent.change(mug.getByLabelText(t.returnCreateForm.reasonCodeLabel), {
        target: { value: "other" },
      });
      await press(button(words.sendAgain));
      expect(await screen.findByText(words.mismatchDenied)).toBeInTheDocument();
      noClaim();
    });

    it("says in the dialog that a refused request's details will be removed", async () => {
      await deniedCreate();
      await press(button(words.startOver));
      const dialog = await screen.findByRole("dialog", { name: words.startOverTitle });
      expect(dialog).toHaveAccessibleDescription(words.discardDenied);
      noClaim();
    });

    it("keeps the line in the title of a denied inspection", async () => {
      mocks.locale = locale;
      items = [received()];
      api.submitInspection.mockResolvedValue(DENIED);
      await show();
      const line = lineBlock(/^Mug/);
      fireEvent.click(line.getByRole("checkbox"));
      await press(line.getByRole("button", { name: t.returnLifecycle.inspectionPass }));
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(saved(": Mug × 2")).toBeInTheDocument();
      noClaim();
    });

    it("keeps the warning where the outcome is unknown", async () => {
      mocks.locale = locale;
      await show();
      fill(t);
      await press(submit());
      await screen.findByRole("region", { name: words.recoveryTitle });
      await press(button(words.startOver));
      const dialog = await screen.findByRole("dialog", { name: words.startOverTitle });
      expect(dialog).toHaveAccessibleDescription(words.discardWarning);
    });
  },
);

describe.each([
  ["en", en, /earlier|may still finish/i],
  ["ar", ar, /قديمة|اللي فات|ممكن لسه يخلص/],
] as [string, Dictionary, RegExp][])(
  "a denial stays a denial when the slot fails on the way, in %s (M2)",
  (locale, t, claim) => {
    const words = t.returnOps;
    const what = words.what.create;
    const noClaim = () => expect(document.body.innerHTML).not.toMatch(claim);
    const saved = () => screen.getByRole("region", { name: words.deniedTitle });
    const checkAgain = () => press(within(saved()).getByRole("button", { name: words.checkAgain }));

    /** A refused create, with the storage failing in the given way once the request is out. */
    async function refused(fault: () => void) {
      mocks.locale = locale;
      api.submitCreateReturn.mockImplementation(async () => {
        fault();
        return { outcome: "forbidden" };
      });
      await show();
      fill(t);
      await press(button(t.returnCreateForm.submit));
      expect(await screen.findByRole("alert")).toBeInTheDocument();
    }
    const restore: (() => void)[] = [];
    afterEach(() => restore.splice(0).forEach((undo) => undo()));

    it("keeps the neutral words when only the read after the marking fails", async () => {
      await refused(() => {
        const getItem = storage.getItem;
        let reads = 0;
        restore.push(() => void (storage.getItem = getItem));
        // the settlement reads, the marking reads, and the next read fails
        storage.getItem = (key) => {
          reads += 1;
          if (reads > 2) throw new Error("storage refused");
          return getItem(key);
        };
      });
      expect(saved()).toHaveTextContent(words.recoveryDenied.replace("{what}", what));
      noClaim();
      restore.splice(0).forEach((undo) => undo());
      await press(button(words.startOver));
      const dialog = await screen.findByRole("dialog", { name: words.startOverTitle });
      expect(dialog).toHaveAccessibleDescription(words.discardDenied);
      noClaim();
    });

    it.each(["getItem", "setItem"] as const)(
      "says it could not be checked, and claims nothing, when %s fails at settlement",
      async (method) => {
        await refused(() => void storage.failing.add(method));
        const unchecked = words.recoveryUnchecked.replace("{what}", what);
        expect(saved()).toHaveTextContent(unchecked);
        noClaim();
        storage.failing.clear();
        await checkAgain();
        expect(saved()).toHaveTextContent(unchecked);
        noClaim();
        await press(button(words.startOver));
        const dialog = await screen.findByRole("dialog", { name: words.startOverTitle });
        expect(dialog).toHaveAccessibleDescription(words.discardUnchecked);
        noClaim();
      },
    );

    it("stays neutral when something else is then entered", async () => {
      await refused(() => void storage.failing.add("getItem"));
      storage.failing.clear();
      const mug = within(screen.getByRole("group", { name: /^Mug/ }));
      fireEvent.change(mug.getByLabelText(t.returnCreateForm.reasonCodeLabel), {
        target: { value: "other" },
      });
      await press(button(words.sendAgain));
      expect(await screen.findByText(words.mismatchDenied)).toBeInTheDocument();
      expect(saved()).toBeInTheDocument();
      noClaim();
    });

    it("warns again once the same key has been sent twice", async () => {
      await refused(() => void storage.failing.add("getItem"));
      storage.failing.clear();
      await press(button(words.sendAgain));
      expect(await screen.findByRole("region", { name: words.recoveryTitle })).toHaveTextContent(
        words.recoveryBody.replace("{what}", what),
      );
    });
  },
);

describe("a lost inspection is resent only as the verdict it was (test note)", () => {
  it("refuses the other verdict, then sends the same verdict, note and key", async () => {
    items = [received({ items: [returnItemJson()] })];
    const first = await show();
    const noteField = () => lineBlock(/^Mug/).getByLabelText(life.inspectionNoteLabel);
    const verdict = async (name: string) => {
      fireEvent.change(noteField(), { target: { value: "cracked" } });
      const line = lineBlock(/^Mug/);
      fireEvent.click(line.getByRole("checkbox"));
      await press(line.getByRole("button", { name }));
    };
    await verdict(life.inspectionFail);
    expect(await screen.findByText(en.returnGuard.unknownResult)).toBeInTheDocument();
    first.unmount();
    await show();
    await verdict(life.inspectionPass);
    expect(await screen.findByText(ops.mismatch)).toBeInTheDocument();
    await digestsSettled();
    expect(api.submitInspection.mock.calls).toHaveLength(1);
    fireEvent.click(lineBlock(/^Mug/).getByRole("checkbox"));
    await verdict(life.inspectionFail);
    expect(await screen.findByRole("button", { name: ops.dismiss })).toBeInTheDocument();
    await digestsSettled();
    expect(api.submitInspection.mock.calls).toHaveLength(2);
    const [sent, again] = api.submitInspection.mock.calls;
    expect(sent![1]).toMatchObject({ passed: false, note: "cracked" });
    expect(again).toEqual(sent);
  });
});

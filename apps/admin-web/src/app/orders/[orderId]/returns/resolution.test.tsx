import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  trackDigests,
  deferred,
  holdDigest,
  holdNextRead,
  installStorage,
  onlyRecord,
  ORDER,
  returnableLine,
  type FakeStorage,
} from "@/components/orders/returns/test-harness";
import { formatCurrency } from "@/lib/format";
import {
  LINE_A,
  LINE_B,
  ORDER_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
} from "@/lib/returns/test-fixtures";
import type * as Orders from "@/lib/api/orders";
import type * as Pending from "@/lib/returns/pending-operation";
import type * as Actions from "./actions";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

/*
 * T4b-2 checkpoint 3 — the resolution on the real returns page with its real owner and server action; only the API,
 * the session and the framework are faked.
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
/** The action runs whole; only its answer is lost on the way back. */
const drop = vi.hoisted(() => ({ answer: false }));
vi.mock("./actions", async (original) => {
  const real = await original<typeof Actions>();
  return {
    ...real,
    resolveReturnAction: async (...args: Parameters<typeof real.resolveReturnAction>) => {
      const state = await real.resolveReturnAction(...args);
      if (drop.answer) throw new Error("the connection dropped");
      return state;
    },
  };
});
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  readSession: vi.fn(),
  refresh: vi.fn(),
  locale: "en",
}));

vi.mock("@/lib/returns/pending-operation", async (original) => {
  const real = await original<typeof Pending>();
  const { gatedRead } = await import("@/components/orders/returns/test-harness");
  return {
    ...real,
    readPending: (...args: Parameters<typeof real.readPending>) =>
      gatedRead(args[1].operation, real.readPending(...args)),
  };
});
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

const copy = en.returnResolution;
const life = en.returnLifecycle;
const ops = en.returnOps;
const guard = en.returnGuard;

type Json = Record<string, unknown>;
let storage: FakeStorage;
let world: Json;

const returnAt = (status: string, more: Json = {}) =>
  returnListJson({
    items: [
      returnJson({
        status,
        approved: true,
        items: [returnItemJson({ disposition: "discard" })],
        ...more,
      }),
    ],
    returnable: [returnableLine(LINE_A, 0), returnableLine(LINE_B, 0, 1)],
  });
const accepted = () => returnAt("items_accepted");
const refunded = (status = "refund_requested") =>
  returnAt(status, {
    version: 4,
    refundOutcome: "refund",
    refundAmountMinor: 1250,
    refundCurrency: "EGP",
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
async function reread(view: ReturnType<typeof render>) {
  const ui = await page();
  await act(async () => {
    view.rerender(ui);
  });
}
const signIn = (role: string) =>
  mocks.readSession.mockResolvedValue({
    roles: [role],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });

const press = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const outcome = () => screen.getByLabelText(life.resolutionOutcomeLabel) as HTMLSelectElement;
const amount = () => screen.queryByLabelText(copy.amountLabel) as HTMLInputElement | null;
const options = () => [...outcome().options].map((option) => option.value);
const set = (element: HTMLElement, value: string) =>
  act(async () => {
    fireEvent.change(element, { target: { value } });
  });
const dialog = () => screen.queryByRole("dialog");
const inDialog = (name: string) => within(dialog()!).getByRole("button", { name });
const submit = () =>
  screen
    .getByLabelText(life.resolutionOutcomeLabel)
    .closest("form")!
    .querySelector<HTMLButtonElement>('button[type="submit"]')!;
const posts = () => api.submitResolution.mock.calls as [string, Json, string][];
const panel = () => screen.queryByRole("region", { name: ops.recoveryTitle });
const settled = () => screen.queryByRole("region", { name: ops.settledTitle });
// Intl puts a no-break space after the code; the queries read it as a space
const money = formatCurrency("en", 1250, "EGP").replace(/\s/g, " ");

async function fillRefund(text = "12.50") {
  await set(outcome(), "refund");
  await set(amount()!, text);
}
/** A send waits for its digest, so it has left and been answered only once the confirm says what with. */
const saidInDialog = async (said: string = guard.unknownResult) =>
  expect(await within(dialog()!).findByRole("alert")).toHaveTextContent(said);
/** The confirm says what answered; then it is closed to read the page behind it. */
async function answeredWith(text: string) {
  expect(await within(dialog()!).findByRole("alert")).toHaveTextContent(text);
  await press(inDialog(ops.cancel));
}
/** A final answer closes the confirm; the page says it. */
async function finishedWith(text: string) {
  expect(await screen.findByRole("alert")).toHaveTextContent(text);
  expect(dialog()).toBeNull();
}
/** Fills, opens the confirm and confirms. */
async function send(kind: "refund" | "replacement" | "repair" = "refund") {
  if (kind === "refund") await fillRefund();
  else await set(outcome(), kind);
  await press(submit());
  await press(inDialog(copy.confirm));
}

trackDigests();

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  drop.answer = false;
  mocks.locale = "en";
  storage = installStorage();
  world = accepted();
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: world }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
  signIn("admin");
  api.submitResolution.mockResolvedValue({ outcome: "unknown" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("who may decide what", () => {
  it("starts empty, with a refund only for who may refund", async () => {
    await show();
    expect(outcome().value).toBe("");
    expect(options()).toEqual(["", "refund", "replacement", "repair"]);
    expect(amount()).toBeNull();
  });

  it("offers an operator no refund", async () => {
    signIn("operator");
    await show();
    expect(options()).toEqual(["", "replacement", "repair"]);
  });

  it("takes the refund away when the role drops", async () => {
    const view = await show();
    await fillRefund();
    signIn("operator");
    await reread(view);
    expect(options()).toEqual(["", "replacement", "repair"]);
    expect(outcome().value).toBe("");
    expect(amount()).toBeNull();
    await press(submit());
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toEqual([]);
  });

  it("sends no refund when the role drops while it is on its way", async () => {
    const view = await show();
    await fillRefund();
    await press(submit());
    const digest = holdDigest();
    fireEvent.click(inDialog(copy.confirm));
    await digest.held;
    signIn("operator");
    await reread(view);
    await act(() => digest.release());
    expect(await screen.findAllByText(ops.factsChanged)).not.toHaveLength(0);
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(storage.data.size).toBe(0);
  });

  it("offers nothing to a viewer, and nothing once a decision is stored", async () => {
    signIn("viewer");
    await show();
    expect(screen.queryByLabelText(life.resolutionOutcomeLabel)).toBeNull();
    signIn("admin");
    world = returnAt("items_accepted", { refundOutcome: "replacement" });
    await show();
    expect(screen.queryByLabelText(life.resolutionOutcomeLabel)).toBeNull();
  });
});

describe("the amount", () => {
  it.each(["10,50", "10,5", "1,25", "١٠٬٥٠", "10 50", "1,2500", "12,34,567"])(
    "refuses %s: a comma that does not group thousands may be meant as a decimal point",
    async (typed) => {
      await show();
      await fillRefund(typed);
      await press(submit());
      expect(screen.getByText(copy.errorAmount.replace("{currency}", "EGP"))).toBeInTheDocument();
      expect(dialog()).toBeNull();
      await digestsSettled();
      expect(posts()).toEqual([]);
    },
  );

  it("is typed as money in the order's currency, which is shown and never typed", async () => {
    await show();
    await set(outcome(), "refund");
    expect(amount()!.value).toBe("");
    expect(amount()).toHaveAccessibleDescription("EGP");
    expect(screen.getByText("EGP").tagName).not.toBe("INPUT");
  });

  it.each([
    ["EGP", "12.50", 1250],
    ["EGP", "7", 700],
    ["EGP", "١٥٠٫٥", 15050],
    ["EGP", "1,250.75", 125075],
    ["EGP", "١٬٢٥٠", 125000],
    ["JPY", "500", 500],
    ["KWD", "1.234", 1234],
  ])("posts %s %s as %d", async (currency, typed, minor) => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: { ...ORDER, currency } });
    await show();
    await fillRefund(typed);
    await press(submit());
    await press(inDialog(copy.confirm));
    await saidInDialog();
    await digestsSettled();
    expect(posts()[0]![1]).toEqual({ outcome: "refund", amountMinor: minor, currency });
  });

  it.each(["", "abc", "0", "0.00", "-5", "1.234", "12.5.0"])(
    "refuses %j beside the field and asks nothing",
    async (typed) => {
      await show();
      await fillRefund(typed);
      await press(submit());
      expect(amount()).toHaveAttribute("aria-invalid", "true");
      expect(amount()).toHaveAccessibleDescription(
        `EGP ${copy.errorAmount.replace("{currency}", "EGP")}`,
      );
      expect(document.activeElement).toBe(amount());
      expect(dialog()).toBeNull();
      await digestsSettled();
      expect(posts()).toEqual([]);
    },
  );

  it("asks for the outcome first", async () => {
    await show();
    await press(submit());
    expect(outcome()).toHaveAttribute("aria-invalid", "true");
    expect(outcome()).toHaveAccessibleDescription(copy.errorOutcome);
    expect(document.activeElement).toBe(outcome());
    expect(dialog()).toBeNull();
  });
});

/** Written out, not formatted by the code under test: what a person reads before the press that sends it. */
describe("the amount that is confirmed is the amount that is sent", () => {
  it.each<["en" | "ar", string, string, string, number]>([
    ["en", "EGP", "12.50", "EGP 12.50", 1250],
    ["en", "JPY", "500", "¥500", 500],
    ["en", "KWD", "1.234", "KWD 1.234", 1234],
    ["ar", "EGP", "12.50", "\u200f12.50 ج.م.\u200f", 1250],
    ["ar", "JPY", "500", "\u200f500 JP¥", 500],
    ["ar", "KWD", "1.234", "\u200f1.234 د.ك.\u200f", 1234],
  ])(
    "in %s, %s %s reads %s and sends %d, also again",
    async (locale, currency, typed, said, minor) => {
      const t = locale === "ar" ? ar : en;
      mocks.locale = locale;
      mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: { ...ORDER, currency } });
      await show();
      const open = async () => {
        const trigger = screen
          .getByLabelText(t.returnLifecycle.resolutionOutcomeLabel)
          .closest("form")!
          .querySelector<HTMLButtonElement>('button[type="submit"]')!;
        await press(trigger);
      };
      await set(screen.getByLabelText(t.returnLifecycle.resolutionOutcomeLabel), "refund");
      await set(screen.getByLabelText(t.returnResolution.amountLabel), typed);
      const summary = t.returnResolution.summaryRefund.replace("{amount}", said);
      await open();
      expect(within(dialog()!).getByText(summary)).toBeInTheDocument();
      await press(inDialog(t.returnResolution.confirm));
      await saidInDialog(t.returnGuard.unknownResult);
      const sent = { outcome: "refund", amountMinor: minor, currency };
      await digestsSettled();
      expect(posts().map((call) => call[1])).toEqual([sent]);
      await press(inDialog(t.returnOps.cancel));
      await open();
      expect(within(dialog()!).getByText(summary)).toBeInTheDocument();
      await press(inDialog(t.returnOps.sendAgain));
      await saidInDialog(t.returnGuard.unknownResult);
      await digestsSettled();
      expect(posts().map((call) => call[1])).toEqual([sent, sent]);
      expect(posts()[1]![2]).toBe(posts()[0]![2]);
    },
  );

  it.each(["90071992547409.91", "10000000000000.00"])(
    "refuses %s, which the action would refuse, beside the field",
    async (typed) => {
      await show();
      await fillRefund(typed);
      await press(submit());
      expect(screen.getByText(copy.errorAmount.replace("{currency}", "EGP"))).toBeInTheDocument();
      expect(amount()).toHaveAttribute("aria-invalid", "true");
      expect(dialog()).toBeNull();
      await digestsSettled();
      expect(posts()).toEqual([]);
    },
  );

  it("sends the largest amount the action takes", async () => {
    await show();
    await fillRefund("9999999999999.99");
    await press(submit());
    expect(within(dialog()!).getByText("Refund: EGP 9,999,999,999,999.99")).toBeInTheDocument();
    await press(inDialog(copy.confirm));
    await saidInDialog();
    await digestsSettled();
    expect(posts()[0]![1]).toMatchObject({ amountMinor: 999999999999999 });
  });
});

describe("a card whose return has left the list states no stored fact", () => {
  async function decided() {
    api.submitResolution.mockImplementation(async () => {
      world = refunded();
      return { outcome: "unknown" };
    });
    const view = await show();
    await send();
    await finishedWith(guard.refundCheckPayments);
    expect(screen.getByRole("alert")).toHaveTextContent(
      copy.storedAmount.replace("{amount}", money),
    );
    return view;
  }

  it("keeps the Payments warning, drops the amount, and has it again with the return", async () => {
    const view = await decided();
    const before = world;
    world = returnListJson({ items: [], returnable: [returnableLine(LINE_A, 0)] });
    await reread(view);
    expect(screen.getByRole("alert")).toHaveTextContent(guard.refundCheckPayments);
    expect(document.body).not.toHaveTextContent(money);
    expect(button(ops.dismiss)).toBeInTheDocument();
    world = before;
    await reread(view);
    expect(screen.getByRole("alert")).toHaveTextContent(
      copy.storedAmount.replace("{amount}", money),
    );
  });

  it("does not take a list that cannot be read for a return that is gone", async () => {
    const view = await decided();
    api.fetchReturnsByOrder.mockResolvedValueOnce({ outcome: "error", message: "down" });
    await reread(view);
    expect(screen.getByRole("alert")).toHaveTextContent(
      copy.storedAmount.replace("{amount}", money),
    );
  });
});

describe("every send is confirmed", () => {
  it("says a refund is a decision to check in Payments, and sends nothing before the confirm", async () => {
    await show();
    await fillRefund();
    await press(submit());
    expect(dialog()).toHaveAccessibleDescription(copy.confirmRefund);
    expect(
      within(dialog()!).getByText(copy.summaryRefund.replace("{amount}", money)),
    ).toBeVisible();
    expect(document.activeElement).toBe(inDialog(ops.cancel));
    await digestsSettled();
    expect(posts()).toEqual([]);
    await press(inDialog(ops.cancel));
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(amount()!.value).toBe("12.50");
  });

  it.each([
    ["replacement", copy.replacementDone],
    ["repair", copy.repairDone],
  ] as const)("posts a %s with no amount and says it was decided", async (kind, said) => {
    api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
    await show();
    await set(outcome(), kind);
    await press(submit());
    expect(dialog()).toHaveAccessibleDescription(copy.confirmOther);
    await press(inDialog(copy.confirm));
    expect(await screen.findByText(said)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[0]![1]).toEqual({ outcome: kind });
    expect(dialog()).toBeNull();
    expect(storage.data.size).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: /^Return 1/ }));
  });

  it("says a recorded refund is to be checked, never that money moved", async () => {
    api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
    await show();
    await send();
    expect(await screen.findByText(copy.refundDone)).toBeInTheDocument();
    for (const dictionary of [en, ar]) {
      const said = Object.values(dictionary.returnResolution).join(" ");
      expect(said).not.toMatch(/refunded|paid|اتدفع|اترد/i);
    }
  });

  it("closes its confirm while the request is out and sends it once", async () => {
    const answer = deferred<unknown>();
    api.submitResolution.mockImplementation(() => answer.take());
    await show();
    await fillRefund();
    await press(submit());
    fireEvent.click(inDialog(copy.confirm));
    await act(() => answer.taken);
    await press(inDialog(ops.cancel));
    expect(dialog()).toBeNull();
    await press(submit());
    expect(dialog()).toBeNull();
    await act(async () => answer.resolve({ outcome: "ok", data: {} }));
    expect(await screen.findByText(copy.refundDone)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });
});

describe("a confirm belongs to what it was opened for", () => {
  const portals = () => document.querySelectorAll('[role="dialog"]').length;
  const inPanel = (name: string) => within(panel()!).getByRole("button", { name });
  async function lose() {
    const view = await show();
    await send();
    await answeredWith(guard.unknownResult);
    return view;
  }

  it.each<[string, () => void]>([
    ["gone", () => storage.data.clear()],
    [
      "started again elsewhere",
      () => {
        const [name, text] = [...storage.data][0]!;
        storage.data.set(name, JSON.stringify({ ...JSON.parse(text), starts: 2 }));
      },
    ],
  ])(
    "closes an open resend when the saved attempt is %s, never making it a first send",
    async (_n, change) => {
      await lose();
      change();
      const release = holdNextRead("resolution");
      await press(inPanel(ops.checkAgain));
      await fillRefund();
      await press(submit());
      expect(dialog()).toHaveAccessibleName(copy.resendTitle);
      await release();
      expect(dialog()).toBeNull();
      await waitFor(() => expect(document.activeElement).not.toBe(document.body));
      await digestsSettled();
      expect(posts()).toHaveLength(1);
    },
  );

  it.each<[string, () => void]>([
    ["a decision is stored", () => (world = refunded("items_accepted"))],
    ["the return moves on", () => (world = returnAt("closed"))],
    ["the version moves", () => (world = returnAt("items_accepted", { version: 9 }))],
    ["the role drops", () => signIn("operator")],
  ])("closes an unsent confirm for good when %s", async (_n, change) => {
    const view = await show();
    await fillRefund();
    await press(submit());
    expect(dialog()).not.toBeNull();
    change();
    await reread(view);
    expect(dialog()).toBeNull();
    world = accepted();
    signIn("admin");
    await reread(view);
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toEqual([]);
    expect(storage.data.size).toBe(0);
  });

  it("sends nothing more from a confirm whose attempt is now saved, however the form is submitted", async () => {
    await show();
    await send();
    expect(await within(dialog()!).findByRole("alert")).toHaveTextContent(guard.unknownResult);
    expect(inDialog(copy.confirm)).toBeDisabled();
    await act(async () => {
      fireEvent.submit(dialog()!.querySelector("form")!);
    });
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(onlyRecord(storage).starts).toBe(1);
  });

  it("never re-arms a refused confirm once what it was opened for has been lost", async () => {
    api.submitResolution.mockResolvedValue({
      outcome: "conflict",
      code: "BUSINESS_RULE",
      message: "server text",
    });
    const view = await show();
    await send();
    expect(await within(dialog()!).findByRole("alert")).toBeInTheDocument();
    // nothing changed: exactly what was reviewed may be confirmed again
    expect(inDialog(copy.confirm)).toBeEnabled();
    api.fetchReturnsByOrder.mockResolvedValueOnce({ outcome: "error", message: "down" });
    await reread(view);
    expect(inDialog(copy.confirm)).toBeDisabled();
    await reread(view);
    expect(inDialog(copy.confirm)).toBeDisabled();
    await act(async () => {
      fireEvent.submit(dialog()!.querySelector("form")!);
    });
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("opens one dialog when the form is pressed while Forget is still reading", async () => {
    await lose();
    await fillRefund();
    const release = holdNextRead("resolution");
    await press(inPanel(ops.forget));
    await press(submit());
    expect(portals()).toBe(0);
    await release();
    const asked = await screen.findByRole("dialog", { name: ops.forgetTitle });
    expect(portals()).toBe(1);
    expect(asked).toContainElement(document.activeElement as HTMLElement);
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("leaves Forget alone while a confirm is open, and lets it open once that is closed", async () => {
    await lose();
    await fillRefund();
    const forget = inPanel(ops.forget);
    await press(submit());
    await press(forget);
    expect(portals()).toBe(1);
    expect(dialog()).toHaveAccessibleName(copy.resendTitle);
    await press(inDialog(ops.cancel));
    await press(inPanel(ops.forget));
    expect(await screen.findByRole("dialog", { name: ops.forgetTitle })).toBeInTheDocument();
    expect(portals()).toBe(1);
  });

  it("lets a confirm open after Forget could not read the slot", async () => {
    await lose();
    storage.failing.add("getItem");
    await press(inPanel(ops.forget));
    expect(portals()).toBe(0);
    storage.failing.clear();
    await fillRefund();
    await press(submit());
    expect(dialog()).toHaveAccessibleName(copy.resendTitle);
  });
});

describe("a final answer finishes the resolution", () => {
  it.each<[string, () => Promise<unknown>, string]>([
    ["a success", async () => ({ outcome: "ok", data: {} }), copy.refundDone],
    [
      "a decision read back after a lost answer",
      async () => {
        world = refunded();
        return { outcome: "unknown" };
      },
      guard.refundCheckPayments,
    ],
  ])("after %s nothing starts from a list that has not caught up", async (_n, reply, said) => {
    api.submitResolution.mockImplementation(reply);
    const view = await show();
    await send();
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(dialog()).toBeNull();
    await press(button(ops.dismiss));
    world = accepted();
    await reread(view);
    await fillRefund();
    expect(submit().disabled).toBe(true);
    await press(submit());
    await act(async () => {
      fireEvent.submit(submit().closest("form")!);
    });
    expect(dialog()).toBeNull();
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(storage.data.size).toBe(0);
  });
});

describe("the answer of the action itself is lost", () => {
  /** The API records the refund; the browser never hears of it. */
  async function lose(kind: "refund" | "replacement" = "refund") {
    api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
    drop.answer = true;
    const view = await show();
    await send(kind);
    return view;
  }

  // Next answers a refresh it cannot fetch with a full page load, so offline the browser's error page would replace the
  // warning: https://github.com/vercel/next.js/issues/43605
  it.each<[string, () => Promise<Response>]>([
    ["cannot be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["answers with an error", async () => new Response(null, { status: 502 })],
  ])(
    "does not reload over the warning while the server %s, nor on Check again",
    async (_n, answer) => {
      const probe = vi.fn(answer);
      vi.stubGlobal("fetch", probe);
      await lose();
      await answeredWith(guard.refundCheckPayments);
      await press(within(panel()!).getByRole("button", { name: ops.checkAgain }));
      await act(async () => void (await new Promise((yes) => setTimeout(yes, 0))));
      expect(probe).toHaveBeenCalledTimes(2);
      expect(mocks.refresh).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent(guard.refundCheckPayments);
      expect(panel()).toBeInTheDocument();
      await digestsSettled();
      expect(posts()).toHaveLength(1);
    },
  );

  it("says to check Payments, reads the page again, keeps the key and sends nothing more", async () => {
    vi.stubGlobal("fetch", async () => new Response('{"status":"ok"}'));
    await lose();
    await answeredWith(guard.refundCheckPayments);
    expect(screen.getByRole("alert")).toHaveTextContent(guard.refundCheckPayments);
    expect(screen.getByRole("alert")).not.toHaveTextContent(guard.checkFirst);
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
    expect(panel()).toBeInTheDocument();
    await digestsSettled();
    expect(onlyRecord(storage).starts).toBe(1);
    expect(posts()).toHaveLength(1);
  });

  it("keeps the record when the list then shows a decision, which the card states", async () => {
    const view = await lose();
    await answeredWith(guard.refundCheckPayments);
    world = refunded("items_accepted");
    await reread(view);
    expect(
      screen.getByText(en.returnScreen.refundDecision.replace("{amount}", money)),
    ).toBeInTheDocument();
    expect(panel()).toBeInTheDocument();
    await digestsSettled();
    expect(onlyRecord(storage).starts).toBe(1);
  });

  it("still warns once the notice is gone and after a reload, and resends only when asked", async () => {
    const view = await lose();
    await answeredWith(guard.refundCheckPayments);
    const { key } = onlyRecord(storage);
    expect(panel()).not.toHaveTextContent(copy.ifRefund);
    // the notice already says it: once on the page
    expect(document.body.textContent!.match(/Payments/g)).toHaveLength(1);
    await press(button(ops.dismiss));
    expect(panel()).toHaveTextContent(copy.ifRefund);
    view.unmount();
    drop.answer = false;
    api.fetchReturnsByOrder.mockResolvedValueOnce({ outcome: "error", message: "down" });
    await show();
    view.unmount();
    await show();
    await screen.findByRole("region", { name: ops.recoveryTitle });
    expect(panel()).toHaveTextContent(copy.ifRefund);
    await press(within(panel()!).getByRole("button", { name: ops.checkAgain }));
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    await fillRefund();
    await press(submit());
    await press(inDialog(ops.sendAgain));
    expect(await screen.findByText(copy.refundDone)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toEqual([posts()[0]![0], posts()[0]![1], key]);
  });

  it("says nothing of Payments when what was lost was no refund", async () => {
    await lose("replacement");
    await answeredWith(guard.unknownResult);
    expect(screen.getByRole("alert")).toHaveTextContent(guard.unknownResult);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("says the conditional warning in Arabic", () => {
    expect(ar.returnResolution.ifRefund).toContain("المدفوعات");
    expect(ar.returnResolution.ifRefund).not.toMatch(/[A-Za-z]/);
  });
});

describe("the reads of a kept refund", () => {
  const inPanel = (name: string) => within(panel()!).getByRole("button", { name });
  async function lose() {
    const view = await show();
    await send();
    await answeredWith(guard.unknownResult);
    expect(panel()).toBeInTheDocument();
    return view;
  }
  async function fillAndConfirm() {
    await fillRefund();
    await press(submit());
    await press(inDialog(ops.sendAgain));
  }

  it("enables nothing until the kept refund has been read", async () => {
    (await lose()).unmount();
    const release = holdNextRead("resolution");
    await show();
    await fillRefund();
    expect(submit().disabled).toBe(true);
    await press(submit());
    expect(dialog()).toBeNull();
    expect(panel()).toBeNull();
    await release();
    expect(panel()).toBeInTheDocument();
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("is not brought back by a Check that answers after it was sent again", async () => {
    await lose();
    const release = holdNextRead("resolution");
    await press(inPanel(ops.checkAgain));
    api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
    await fillAndConfirm();
    expect(await screen.findByText(copy.refundDone)).toBeInTheDocument();
    await release();
    expect(panel()).toBeNull();
    expect(screen.getByText(copy.refundDone)).toBeInTheDocument();
  });

  it("is not brought back by a Check that answers after it was given up", async () => {
    await lose();
    const release = holdNextRead("resolution");
    await press(inPanel(ops.checkAgain));
    await press(inPanel(ops.forget));
    const asked = await screen.findByRole("dialog", { name: ops.forgetTitle });
    await press(within(asked).getByRole("button", { name: ops.forget }));
    expect(panel()).toBeNull();
    await release();
    expect(panel()).toBeNull();
  });

  it("still opens the discard question when Check is pressed while it is opening", async () => {
    await lose();
    const release = holdNextRead("resolution");
    await press(inPanel(ops.forget));
    await press(inPanel(ops.checkAgain));
    await release();
    expect(await screen.findByRole("dialog", { name: ops.forgetTitle })).toBeInTheDocument();
  });

  it("offers no Check while the send is out, and settles it", async () => {
    await lose();
    const answer = deferred<unknown>();
    api.submitResolution.mockImplementation(() => answer.take());
    await fillRefund();
    await press(submit());
    fireEvent.click(inDialog(ops.sendAgain));
    await act(() => answer.taken);
    await press(inDialog(ops.cancel));
    // no panel while it is out, so no Check can race it
    expect(screen.queryByRole("button", { name: ops.checkAgain })).toBeNull();
    await act(async () => answer.resolve({ outcome: "ok", data: {} }));
    expect(await screen.findByText(copy.refundDone)).toBeInTheDocument();
    expect(panel()).toBeNull();
    await digestsSettled();
    expect(posts()).toHaveLength(2);
  });
});

/** The order read can fail on the very refresh that follows the loss: the board and its warning are then not there. */
describe("an order that cannot be read after a lost refund", () => {
  const down = { outcome: "error", message: "down" };
  const said = () => screen.queryByText(en.returnScreen.refundUnread);
  /** Settles when the page is next asked to read again. */
  const nextRefresh = () =>
    new Promise<void>((yes) => void mocks.refresh.mockImplementationOnce(() => yes()));

  async function lose() {
    vi.stubGlobal("fetch", async () => new Response('{"status":"ok"}'));
    api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
    drop.answer = true;
    const view = await show();
    const refreshed = nextRefresh();
    await send();
    await answeredWith(guard.refundCheckPayments);
    await act(() => refreshed);
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    expect(storage.data.size).toBe(1);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    return view;
  }

  /** The real order read, given a 200 whose body stops half way. */
  async function cutOffOrderRead() {
    const real = await vi.importActual<typeof Orders>("@/lib/api/orders");
    vi.stubEnv("RUNTIME_API_URL", "http://api.test");
    vi.stubEnv("TENANT_DEFAULT_ID", "tenant-1");
    vi.stubGlobal("fetch", async () => new Response('{"id":"'));
    mocks.fetchOrder.mockImplementationOnce(real.fetchOrder);
  }

  it.each<
    ["en" | "ar", "the refresh after the loss" | "Check again", "answers error" | "is cut off"]
  >([
    ["en", "the refresh after the loss", "answers error"],
    ["ar", "the refresh after the loss", "answers error"],
    ["en", "Check again", "answers error"],
    ["ar", "Check again", "answers error"],
    ["en", "the refresh after the loss", "is cut off"],
    ["ar", "the refresh after the loss", "is cut off"],
    ["en", "Check again", "is cut off"],
    ["ar", "Check again", "is cut off"],
  ])(
    "keeps the Payments guidance in %s on %s when the order read %s",
    async (locale, path, how) => {
      const t = locale === "ar" ? ar : en;
      const view = await lose();
      const kept = [...storage.data.entries()];
      if (path === "Check again") {
        const again = nextRefresh();
        await press(within(panel()!).getByRole("button", { name: ops.checkAgain }));
        await act(() => again);
        await digestsSettled();
        expect(mocks.refresh).toHaveBeenCalledTimes(2);
      }
      mocks.locale = locale;
      if (how === "is cut off") await cutOffOrderRead();
      else mocks.fetchOrder.mockResolvedValueOnce(down);
      await reread(view);
      expect(screen.getByText(t.returnScreen.refundUnread)).toBeInTheDocument();
      expect(screen.getByText(t.orderDetail.error)).toBeInTheDocument();
      // nothing of the order, no amount, and no claim that anything was sent
      expect(document.body).not.toHaveTextContent(ORDER.orderNumber);
      expect(document.body).not.toHaveTextContent("12.50");
      await digestsSettled();
      expect([...storage.data.entries()]).toEqual(kept);
      expect(posts()).toHaveLength(1);

      mocks.locale = "en";
      await reread(view);
      expect(said()).toBeNull();
      await screen.findByRole("region", { name: ops.recoveryTitle });
      expect(panel()).toHaveTextContent(copy.ifRefund);
      await digestsSettled();
      expect([...storage.data.entries()]).toEqual(kept);
      expect(posts()).toHaveLength(1);
      // the loss and each Check again, nothing more
      expect(mocks.refresh).toHaveBeenCalledTimes(path === "Check again" ? 2 : 1);
    },
  );

  it.each([
    ["unauthorized", en.orderDetail.unauthorized],
    ["not_found", en.orderDetail.notFound],
  ])("says nothing of refunds for an order read that answers %s", async (result, message) => {
    mocks.fetchOrder.mockResolvedValue({ outcome: result });
    await show();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(said()).toBeNull();
    expect(document.body).not.toHaveTextContent("Payments");
  });

  it("says it in both languages, the Arabic one in Arabic", () => {
    expect(en.returnScreen.refundUnread).toBe(
      "If you just tried a refund, check Payments before you send anything again.",
    );
    expect(ar.returnScreen.refundUnread).toBe(
      "لو لسه مجرّب ترجّع فلوس، راجع المدفوعات قبل ما تبعت أي حاجة تاني.",
    );
  });
});

/** T5 D4: the API's 422 on the amount, seen on the page. */
describe("a refund amount the API refuses", () => {
  const OVER = {
    outcome: "invalid",
    message: "Refund amount exceeds the refundable amount for this order",
    code: "VALIDATION",
    fields: [{ field: "amountMinor", message: "could not be verified against Payments/Orders" }],
  };
  const said = en.returnGuard.refundAmountRefused;
  const marked = () => {
    expect(amount()).toHaveAttribute("aria-invalid", "true");
    expect(amount()).toHaveAccessibleDescription(`EGP ${said}`);
    // one visible copy on the page behind the dialog
    expect(screen.getAllByText(said)).toHaveLength(1);
  };
  const unmarked = () => {
    expect(amount()).not.toHaveAttribute("aria-invalid");
    expect(amount()).toHaveAccessibleDescription("EGP");
  };

  async function refuse() {
    api.submitResolution.mockResolvedValue(OVER);
    const view = await show();
    await send();
    await answeredWith(said);
    return view;
  }

  it("says so in the dialog and marks the amount with that sentence, once", async () => {
    await refuse();
    marked();
    expect(screen.queryByText(en.formErrors.invalid)).toBeNull();
  });

  it("keeps the mark and its reason when the notice is dismissed", async () => {
    await refuse();
    await press(button(ops.dismiss));
    marked();
  });

  it("drops the mark when the amount is edited", async () => {
    await refuse();
    await set(amount()!, "1.00");
    unmarked();
  });

  it("drops the mark when the outcome is edited", async () => {
    await refuse();
    await set(outcome(), "repair");
    await set(outcome(), "refund");
    unmarked();
  });

  it("does not mark the amount for a refusal that names no amount", async () => {
    api.submitResolution.mockResolvedValue({ ...OVER, fields: [] });
    await show();
    await send();
    await answeredWith(guard.refused);
    expect(screen.queryByText(en.formErrors.invalid)).toBeNull();
    unmarked();
  });

  it("sends another amount under a new key after a first refusal", async () => {
    await refuse();
    api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
    await set(amount()!, "10.00");
    await press(submit());
    await press(inDialog(copy.confirm));
    expect(await screen.findByText(copy.refundDone)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()).toHaveLength(2);
    expect(posts()[1]![1]).toMatchObject({ amountMinor: 1000 });
    expect(posts()[1]![2]).not.toBe(posts()[0]![2]);
    expect(screen.queryByText(said)).toBeNull();
  });
});

describe("a lost or refused refund is never sent again by itself", () => {
  const FAILURES: [string, () => Promise<unknown>][] = [
    ["a thrown call", () => Promise.reject(new Error("network"))],
    ["a 409", async () => ({ outcome: "conflict", code: "BUSINESS_RULE", message: "server text" })],
    [
      "a 422",
      async () => ({ outcome: "invalid", code: "VALIDATION", message: "text", fields: [] }),
    ],
  ];

  it.each(FAILURES)("after %s with the decision stored: check Payments", async (_n, fail) => {
    api.submitResolution.mockImplementation(async () => {
      world = refunded();
      return fail();
    });
    const view = await show();
    await send();
    await finishedWith(guard.refundCheckPayments);
    expect(screen.getByRole("alert")).toHaveTextContent(
      copy.storedAmount.replace("{amount}", money),
    );
    await reread(view);
    expect(panel()).toBeNull();
    expect(settled()).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    expect(
      screen.getByText(en.returnScreen.refundDecision.replace("{amount}", money)),
    ).toBeInTheDocument();
    expect(posts()).toHaveLength(1);
  });

  it("with the re-read failing: check Payments, keep the key, and resend only on request", async () => {
    let down = false;
    api.fetchReturnsByOrder.mockImplementation(async () =>
      down ? { outcome: "error", message: "down" } : { outcome: "ok", list: world },
    );
    api.submitResolution.mockImplementation(async () => {
      down = true;
      return { outcome: "unknown" };
    });
    const view = await show();
    await send();
    await answeredWith(guard.refundCheckPayments);
    expect(panel()).toBeInTheDocument();
    expect(settled()).toBeNull();
    const { key } = onlyRecord(storage);
    view.unmount();
    down = false;
    await show();
    await screen.findByRole("region", { name: ops.recoveryTitle });
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
    await fillRefund();
    expect(submit()).toHaveTextContent(ops.sendAgain);
    await press(submit());
    expect(dialog()).toHaveAccessibleName(copy.resendTitle);
    await digestsSettled();
    expect(posts()).toHaveLength(1);
    await press(inDialog(ops.sendAgain));
    expect(await screen.findByText(copy.refundDone)).toBeInTheDocument();
    await digestsSettled();
    expect(posts()[1]).toEqual([posts()[0]![0], posts()[0]![1], key]);
  });

  it("does not send a kept refund again for someone who may not refund", async () => {
    const view = await show();
    await send();
    await answeredWith(guard.unknownResult);
    view.unmount();
    signIn("operator");
    await show();
    await screen.findByRole("region", { name: ops.recoveryTitle });
    expect(options()).toEqual(["", "replacement", "repair"]);
    await set(outcome(), "replacement");
    await press(submit());
    await press(inDialog(ops.sendAgain));
    await answeredWith(ops.mismatch);
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("keeps the Payments sentence on a restored attempt after a press that sent nothing", async () => {
    const view = await show();
    await send();
    await answeredWith(guard.unknownResult);
    view.unmount();
    await show();
    await screen.findByRole("region", { name: ops.recoveryTitle });
    await fillRefund("21.30");
    await press(submit());
    await press(inDialog(ops.sendAgain));
    await answeredWith(ops.mismatch);
    expect(screen.getByRole("alert")).toHaveTextContent(ops.mismatch);
    expect(panel()).toHaveTextContent(copy.ifRefund);
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("keeps the Payments guidance after an unconfirmed answer, once the confirm is closed", async () => {
    await show();
    await send();
    await answeredWith(guard.unknownResult);
    const kept = [...storage.data.entries()];
    expect(screen.getByRole("alert")).toHaveTextContent(guard.unknownResult);
    expect(panel()).toHaveTextContent(copy.ifRefund);
    await digestsSettled();
    expect([...storage.data.entries()]).toEqual(kept);
    expect(onlyRecord(storage)).toMatchObject({ key: posts()[0]![2], starts: 1 });
    expect(posts()).toHaveLength(1);
  });

  it("keeps the Payments guidance when the second confirm finds no one signed in", async () => {
    api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
    drop.answer = true;
    const view = await show();
    await send();
    await answeredWith(guard.refundCheckPayments);
    view.unmount();
    drop.answer = false;
    const kept = [...storage.data.entries()];
    await show();
    await screen.findByRole("region", { name: ops.recoveryTitle });
    expect(panel()).toHaveTextContent(copy.ifRefund);
    await fillRefund();
    await press(submit());
    mocks.readSession.mockResolvedValue(null);
    await press(inDialog(ops.sendAgain));
    await answeredWith(en.formErrors.unauthorized);
    expect(panel()).toHaveTextContent(copy.ifRefund);
    await digestsSettled();
    expect([...storage.data.entries()]).toEqual(kept);
    expect(posts()).toHaveLength(1);
  });

  it.each(["en", "ar"] as const)(
    "keeps the Payments guidance in %s while the returns list cannot be read after a reload",
    async (locale) => {
      const t = locale === "ar" ? ar : en;
      api.submitResolution.mockResolvedValue({ outcome: "ok", data: {} });
      drop.answer = true;
      const view = await show();
      await send();
      await answeredWith(guard.refundCheckPayments);
      view.unmount();
      drop.answer = false;
      const kept = [...storage.data.entries()];
      const { key } = onlyRecord(storage);

      mocks.locale = locale;
      api.fetchReturnsByOrder.mockResolvedValueOnce({ outcome: "error", message: "down" });
      const reloaded = await show();
      expect(screen.getByText(t.returnScreen.unavailable)).toBeInTheDocument();
      expect(screen.getByText(t.returnScreen.refundUnread)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent("12.50");
      await digestsSettled();
      expect([...storage.data.entries()]).toEqual(kept);
      expect(posts()).toHaveLength(1);

      mocks.locale = "en";
      await reread(reloaded);
      await screen.findByRole("region", { name: ops.recoveryTitle });
      expect(panel()).toHaveTextContent(copy.ifRefund);
      expect(screen.queryByText(en.returnScreen.refundUnread)).toBeNull();
      await digestsSettled();
      expect(onlyRecord(storage).key).toBe(key);
      expect([...storage.data.entries()]).toEqual(kept);
      expect(posts()).toHaveLength(1);
    },
  );

  it("holds a stored decision whose record stays, and clears it without a second post", async () => {
    api.submitResolution.mockImplementation(async () => {
      world = refunded();
      storage.failing.add("removeItem");
      return { outcome: "unknown" };
    });
    await show();
    await send();
    await finishedWith(guard.refundCheckPayments);
    expect(settled()).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(guard.refundCheckPayments);
    expect(panel()).toBeNull();
    await press(button(ops.dismiss));
    expect(settled()).toBeInTheDocument();
    storage.failing.clear();
    await press(within(settled()!).getByRole("button", { name: ops.checkAgain }));
    expect(settled()).toBeNull();
    await digestsSettled();
    expect(storage.data.size).toBe(0);
    expect(posts()).toHaveLength(1);
  });

  it("forgets a kept refund only after warning that it may still finish, sending nothing", async () => {
    await show();
    await send();
    await answeredWith(guard.unknownResult);
    await press(within(panel()!).getByRole("button", { name: ops.forget }));
    const asked = await screen.findByRole("dialog", { name: ops.forgetTitle });
    expect(asked).toHaveAccessibleDescription(ops.discardWarning);
    await press(within(asked).getByRole("button", { name: ops.forget }));
    expect(panel()).toBeNull();
    await digestsSettled();
    expect(posts()).toHaveLength(1);
  });

  it("sends nothing when the decision is already stored at the press", async () => {
    await show();
    await fillRefund();
    await press(submit());
    world = refunded("items_accepted");
    await press(inDialog(copy.confirm));
    await finishedWith(guard.refundCheckPayments);
    await digestsSettled();
    expect(posts()).toEqual([]);
  });

  it("shows the decision after the return has closed", async () => {
    world = refunded("closed");
    await show();
    expect(
      screen.getByText(en.returnScreen.refundDecision.replace("{amount}", money)),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText(life.resolutionOutcomeLabel)).toBeNull();
    expect(screen.queryByText(RETURN_ID)).toBeNull();
  });
});

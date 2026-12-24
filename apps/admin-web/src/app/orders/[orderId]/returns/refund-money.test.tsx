import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestsSettled,
  installStorage,
  ORDER,
  trackDigests,
  type FakeStorage,
} from "@/components/orders/returns/test-harness";
import { formatCurrency } from "@/lib/format";
import { ORDER_ID, RETURN_ID, returnJson, returnListJson } from "@/lib/returns/test-fixtures";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

/*
 * Wave 3b-2a — what became of a return's refund, finishing it, and closing without it: the real returns page, its real
 * owners and server actions; only the API, the session and the framework are faked.
 */
const api = vi.hoisted(() => ({
  fetchReturnByOrder: vi.fn(),
  fetchReturnsByOrder: vi.fn(),
  submitClose: vi.fn(),
  submitCloseWithoutRefund: vi.fn(),
  finishReturnRefund: vi.fn(),
  submitResolution: vi.fn(),
}));
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  readSession: vi.fn(),
  revalidatePath: vi.fn(),
  locale: "en",
}));
vi.mock("@/lib/api/returns", () => api);
vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) => roles[0],
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: mocks.locale }) }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: Page } = await import("./page");

const k = en.returnRefund;
const life = en.returnLifecycle;
type Json = Record<string, unknown>;
let storage: FakeStorage;
let world: Json;

const refundReturn = (settlement: string | undefined, more: Json = {}) =>
  returnListJson({
    items: [
      returnJson({
        status: "refund_requested",
        refundOutcome: "refund",
        refundAmountMinor: 1250,
        refundCurrency: "EGP",
        ...(settlement === undefined
          ? {}
          : { refundSettlement: settlement, refundPaymentIntentId: null }),
        ...more,
      }),
    ],
  });
const money = formatCurrency("en", 1250, "EGP").replace(/\s/g, " ");

async function show(list: Json, role = "admin") {
  world = list;
  mocks.readSession.mockResolvedValue({
    roles: [role],
    tenantId: "tenant-1",
    principalId: "staff-1",
  });
  const page = () => Page({ params: Promise.resolve({ orderId: ORDER_ID }) });
  const ui = await page();
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(ui);
  });
  return {
    async again(next: Json) {
      world = next;
      const later = await page();
      await act(async () => {
        view.rerender(later);
      });
    },
  };
}
const button = (name: string) => screen.queryByRole("button", { name });
const press = (element: HTMLElement | null) =>
  act(async () => {
    fireEvent.click(element!);
  });
const type = (text: string) =>
  act(async () => {
    fireEvent.change(within(screen.getByRole("dialog")).getByRole("textbox"), {
      target: { value: text },
    });
  });
const dialog = () => within(screen.getByRole("dialog"));
/** Opens the confirm of `trigger`; its own button carries the same words. */
async function open(trigger: string) {
  await press(button(trigger));
  return dialog().getByRole("button", { name: trigger });
}
const gone = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

trackDigests();
beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  mocks.locale = "en";
  storage = installStorage();
  api.fetchReturnsByOrder.mockImplementation(async () => ({ outcome: "ok", list: world }));
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: ORDER });
});

describe("what the card says and offers", () => {
  const LINES = {
    completed: "completed",
    unconfirmed: "unconfirmed",
    refused: "refused",
    not_started: "notStarted",
  } as const;
  const OFFERS = [
    ["completed", { finish: false, close: true, without: false }],
    ["unconfirmed", { finish: true, close: false, without: false }],
    ["refused", { finish: true, close: false, without: true }],
    ["not_started", { finish: true, close: false, without: true }],
  ] as const;

  it.each(OFFERS)("%s: %j", async (settlement, offers) => {
    await show(refundReturn(settlement));
    for (const [state, line] of Object.entries(LINES)) {
      expect(screen.queryByText(k[line]) !== null).toBe(state === settlement);
    }
    expect(button(k.finish) !== null).toBe(offers.finish);
    expect(button(life.close) !== null).toBe(offers.close);
    expect(button(k.closeWithout) !== null).toBe(offers.without);
    expect(screen.queryByRole("link", { name: k.openOrder }) !== null).toBe(
      settlement === "unconfirmed",
    );
    // the decision no longer says that nothing is known of the money
    expect(screen.queryByText(/Money movement/)).toBeNull();
    expect(document.body.textContent?.replace(/\s/g, " ")).toContain(money);
  });

  it.each(OFFERS)("in Arabic: %s", async (settlement) => {
    mocks.locale = "ar";
    await show(refundReturn(settlement));
    expect(screen.getByText(ar.returnRefund[LINES[settlement]])).toBeInTheDocument();
  });

  it("an older API says nothing of it: the card is as before", async () => {
    await show(refundReturn(undefined));
    expect(screen.getByText(/Money movement/)).toBeInTheDocument();
    expect(button(life.close)).not.toBeNull();
    expect(button(k.finish)).toBeNull();
    expect(button(k.closeWithout)).toBeNull();
  });

  it("a closed return offers nothing", async () => {
    await show(refundReturn("not_started", { status: "closed" }));
    expect(screen.getByText(k.notStarted)).toBeInTheDocument();
    for (const name of [k.finish, k.closeWithout, life.close]) expect(button(name)).toBeNull();
  });

  it.each([
    ["operator", "refused", { says: true, close: false }],
    ["operator", "completed", { says: false, close: true }],
    ["viewer", "refused", { says: false, close: false }],
  ])("%s, %s: moves no money", async (role, settlement, expected) => {
    await show(refundReturn(settlement), role);
    expect(button(k.finish)).toBeNull();
    expect(button(k.closeWithout)).toBeNull();
    expect(screen.queryByText(k.adminOnly) !== null).toBe(expected.says);
    expect(button(life.close) !== null).toBe(expected.close);
  });
});

describe("finishing the refund", () => {
  it("asks with the decided amount, sends once, and says it was paid", async () => {
    api.finishReturnRefund.mockResolvedValue({
      outcome: "ok",
      data: { returnId: RETURN_ID, state: "completed" },
    });
    const { again } = await show(refundReturn("refused"));
    const confirm = await open(k.finish);
    const described = screen
      .getByRole("dialog", { name: k.finishTitle })
      .getAttribute("aria-describedby");
    expect(document.getElementById(described!)?.textContent?.replace(/\s/g, " ")).toBe(
      k.finishWarning.replace("{amount}", money),
    );
    expect(dialog().getByRole("button", { name: en.returnOps.cancel })).toHaveFocus();
    expect(dialog().queryByRole("textbox")).toBeNull();
    act(() => {
      confirm.click();
      confirm.click();
    });
    expect(await screen.findByText(k.finishDone)).toBeInTheDocument();
    await gone();
    await digestsSettled();
    expect(api.finishReturnRefund).toHaveBeenCalledTimes(1);
    expect(api.finishReturnRefund).toHaveBeenCalledWith(RETURN_ID, undefined, expect.any(String));
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/orders/${ORDER_ID}`);
    expect(storage.data.size).toBe(0);
    await again(refundReturn("completed", { version: 4 }));
    expect(button(k.finish)).toBeNull();
    expect(button(life.close)).not.toBeNull();
  });

  it("Escape sends nothing and gives focus back", async () => {
    await show(refundReturn("refused"));
    await open(k.finish);
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    });
    await gone();
    await waitFor(() => expect(button(k.finish)).toHaveFocus());
    await digestsSettled();
    expect(api.finishReturnRefund).not.toHaveBeenCalled();
  });

  it("names what was already refunded on this order", async () => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: { ...ORDER, refundedMinor: 1250 } });
    await show(refundReturn("not_started"));
    await open(k.finish);
    expect(
      dialog().getByText(k.alreadyRefunded.replace("{amount}", money), {
        normalizer: (text) => text.replace(/\s/g, " "),
      }),
    ).toBeInTheDocument();
  });

  it("not confirmed is never a success", async () => {
    api.finishReturnRefund.mockResolvedValue({
      outcome: "ok",
      data: { returnId: RETURN_ID, state: "unconfirmed", refundId: "refund-1" },
    });
    await show(refundReturn("refused"));
    await press(await open(k.finish));
    expect(await dialog().findByRole("alert")).toHaveTextContent(k.unconfirmed);
    expect(screen.queryByText(k.finishDone)).toBeNull();
    expect(storage.data.size).toBe(0);
  });

  it("an unproven old failure asks for a note first, then sends it", async () => {
    api.finishReturnRefund.mockResolvedValueOnce({
      outcome: "conflict",
      message: "server text",
      code: "RETURN_REFUND_UNPROVEN",
    });
    await show(refundReturn("refused"));
    const confirm = await open(k.finish);
    await press(confirm);
    expect(await dialog().findByRole("alert")).toHaveTextContent(
      en.returnGuard.codes.RETURN_REFUND_UNPROVEN,
    );
    expect(confirm).toBeDisabled();
    expect(dialog().getByLabelText(k.unprovenNote)).toHaveAttribute("maxlength", "500");
    await type("   ");
    expect(confirm).toBeDisabled();
    await type(" not on the dashboard ");
    api.finishReturnRefund.mockResolvedValueOnce({
      outcome: "ok",
      data: { returnId: RETURN_ID, state: "completed" },
    });
    await press(confirm);
    expect(await screen.findByText(k.finishDone)).toBeInTheDocument();
    expect(api.finishReturnRefund).toHaveBeenLastCalledWith(
      RETURN_ID,
      "not on the dashboard",
      expect.any(String),
    );
  });

  it.each([
    "REFUND_REFUSED",
    "REFUND_UNCONFIRMED",
    "RETURN_REFUND_NOT_POSSIBLE",
    "RETURN_REFUND_NOT_DECIDED",
  ] as const)("%s is over: said in our words, and it can be pressed again", async (code) => {
    api.finishReturnRefund.mockResolvedValue({ outcome: "conflict", message: "server text", code });
    await show(refundReturn("refused"));
    const confirm = await open(k.finish);
    await press(confirm);
    expect(await dialog().findByRole("alert")).toHaveTextContent(en.returnGuard.codes[code]);
    expect(storage.data.size).toBe(0);
    await press(confirm);
    await waitFor(() => expect(api.finishReturnRefund).toHaveBeenCalledTimes(2));
  });

  it("a lost answer keeps the attempt and says to check first", async () => {
    api.finishReturnRefund.mockResolvedValue({ outcome: "unknown" });
    await show(refundReturn("refused"));
    await press(await open(k.finish));
    expect(await dialog().findByRole("alert")).toHaveTextContent(en.returnGuard.unknownResult);
    expect(storage.data.size).toBe(1);
  });
});

describe("closing without the refund", () => {
  it("needs a reason and sends it", async () => {
    api.submitCloseWithoutRefund.mockResolvedValue({
      outcome: "ok",
      data: { returnId: RETURN_ID, status: "closed" },
    });
    await show(refundReturn("refused"));
    const confirm = await open(k.closeWithout);
    expect(screen.getByRole("dialog", { name: k.closeWithoutTitle })).toHaveAccessibleDescription(
      k.closeWithoutWarning,
    );
    expect(confirm).toBeDisabled();
    expect(dialog().getByLabelText(k.noteLabel)).toHaveAttribute("maxlength", "500");
    await type("  ");
    expect(confirm).toBeDisabled();
    await type(" cash in the shop ");
    await press(confirm);
    expect(await screen.findByText(life.closeDone)).toBeInTheDocument();
    expect(api.submitCloseWithoutRefund).toHaveBeenCalledWith(
      RETURN_ID,
      "cash in the shop",
      expect.any(String),
    );
    expect(api.submitClose).not.toHaveBeenCalled();
    expect(api.finishReturnRefund).not.toHaveBeenCalled();
  });

  it("a refund on its way refuses it, and nothing is left saved", async () => {
    api.submitCloseWithoutRefund.mockResolvedValue({
      outcome: "conflict",
      message: "server text",
      code: "REFUND_UNCONFIRMED",
    });
    await show(refundReturn("not_started"));
    const confirm = await open(k.closeWithout);
    await type("cash");
    await press(confirm);
    expect(await dialog().findByRole("alert")).toHaveTextContent(
      en.returnGuard.codes.REFUND_UNCONFIRMED,
    );
    expect(storage.data.size).toBe(0);
  });

  it("is taken away when the refund turns out paid while the question is open", async () => {
    const { again } = await show(refundReturn("not_started"));
    await open(k.closeWithout);
    await type("cash");
    await again(refundReturn("completed"));
    await gone();
    await digestsSettled();
    expect(api.submitCloseWithoutRefund).not.toHaveBeenCalled();
  });
});

describe("a resolution whose refund did not go through", () => {
  it.each(["REFUND_REFUSED", "REFUND_UNCONFIRMED", "RETURN_REFUND_NOT_POSSIBLE"] as const)(
    "%s: the decision stays, and its own reason is said",
    async (code) => {
      api.submitResolution.mockImplementation(async () => {
        world = refundReturn("refused", { version: 4 });
        return { outcome: "conflict", message: "server text", code };
      });
      await show(returnListJson({ items: [returnJson({ status: "items_accepted" })] }));
      await act(async () => {
        fireEvent.change(screen.getByLabelText(life.resolutionOutcomeLabel), {
          target: { value: "refund" },
        });
      });
      await act(async () => {
        fireEvent.change(screen.getByLabelText(en.returnResolution.amountLabel), {
          target: { value: "12.50" },
        });
      });
      await press(button(life.resolve));
      await press(dialog().getByRole("button", { name: en.returnResolution.confirm }));
      expect(await screen.findByRole("alert")).toHaveTextContent(en.returnGuard.codes[code]);
      expect(storage.data.size).toBe(0);
    },
  );
});

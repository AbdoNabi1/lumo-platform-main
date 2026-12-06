import { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StockDraftProvider } from "@/components/inventory/stock-draft-context";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

const mocks = vi.hoisted(() => ({ readSession: vi.fn(), locale: undefined as string | undefined }));

vi.mock("@/lib/auth/session", () => ({ readSession: mocks.readSession }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (mocks.locale === undefined ? undefined : { value: mocks.locale }),
  }),
}));
vi.mock("@/app/inventory/actions", () => ({
  saveStockBatchAction: vi.fn(),
  loadAdjustmentsAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const { default: InventoryLayout } = await import("./layout");

beforeEach(() => {
  expect.hasAssertions();
  mocks.locale = undefined;
  mocks.readSession.mockReset().mockResolvedValue({ tenantId: "tenant-a", principalId: "staff-1" });
});

describe("Inventory layout", () => {
  it("mounts StockDraftProvider around children", async () => {
    const child = <p>the page</p>;
    const tree = await InventoryLayout({ children: child });
    expect(isValidElement(tree)).toBe(true);
    const element = tree as React.ReactElement<{
      children: unknown;
      copy: unknown;
      sessionKey: string;
    }>;
    expect(element.type).toBe(StockDraftProvider);
    expect(element.props.children).toBe(child);
    expect(element.props.copy).toBe(en.stockAdjust);
    expect(element.props.sessionKey).toBe("tenant-a:staff-1");
  });

  it("keys the draft store by the session, so the next staff member starts clean", async () => {
    const first = (await InventoryLayout({ children: null })) as React.ReactElement<{
      sessionKey: string;
    }>;
    mocks.readSession.mockResolvedValue({ tenantId: "tenant-a", principalId: "staff-2" });
    const second = (await InventoryLayout({ children: null })) as React.ReactElement<{
      sessionKey: string;
    }>;
    mocks.readSession.mockResolvedValue(null);
    const anonymous = (await InventoryLayout({ children: null })) as React.ReactElement<{
      sessionKey: string;
    }>;
    expect(
      new Set([first.props.sessionKey, second.props.sessionKey, anonymous.props.sessionKey]).size,
    ).toBe(3);
  });

  it("passes the staff member's language to the provider", async () => {
    mocks.locale = "ar";
    const tree = (await InventoryLayout({ children: null })) as React.ReactElement<{
      copy: unknown;
    }>;
    expect(tree.props.copy).toBe(ar.stockAdjust);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { emptyFormValues } from "@/lib/discounts/form";
import { en } from "@/messages/en";

/** Without the wake-up a create can stay on "Creating…" although the record is stored. */
const wake = vi.hoisted(() => vi.fn(() => null));
const action = vi.hoisted(() => vi.fn());
vi.mock("@/components/wake-while-pending", () => ({ WakeWhilePending: wake }));
vi.mock("@/app/brands/actions", () => ({ createBrandAction: action }));
vi.mock("@/app/categories/actions", () => ({ createCategoryAction: action }));
vi.mock("@/app/collections/actions", () => ({ createCollectionAction: action }));
vi.mock("@/app/discounts/actions", () => ({
  saveDiscountAction: action,
  activateDiscountAction: vi.fn(),
  deactivateDiscountAction: vi.fn(),
  deleteDiscountAction: vi.fn(),
}));
vi.mock("@/app/online-store/navigation/actions", () => ({
  createMenuAction: action,
  saveMenuAction: vi.fn(),
  deleteMenuAction: vi.fn(),
  searchLinkTargetsAction: vi.fn(),
}));

const { BrandCreateForm } = await import("./brands/brand-create-form");
const { CategoryCreateForm } = await import("./categories/category-create-form");
const { CollectionCreateForm } = await import("./collections/collection-create-form");
const { MenuEditor } = await import("./online-store/menu-editor");
const { DiscountEditor } = await import("./discounts/editor/discount-editor");

const refused = { status: "error", message: "refused", fieldErrors: {} };
const screens = [
  ["brand", <BrandCreateForm key="b" t={en} />, en.brandCreateForm.submit],
  ["category", <CategoryCreateForm key="c" categories={[]} t={en} />, en.categoryCreateForm.submit],
  ["collection", <CollectionCreateForm key="k" t={en} />, en.collections.form.save],
  [
    "menu",
    <MenuEditor key="m" t={en} locale="en" menu={null} canEdit />,
    en.onlineStoreNavigation.save,
  ],
  [
    "discount",
    <DiscountEditor
      key="d"
      mode="create"
      discount={null}
      initialValues={emptyFormValues("amount_off_order", new Date(0), "Africa/Cairo")}
      currency="EGP"
      timeZone="Africa/Cairo"
      zone="EET"
      t={en}
      locale="en"
    />,
    en.discounts.form.save,
  ],
] as const;

beforeEach(() => {
  expect.hasAssertions();
  action.mockReset();
});

describe("a create screen wakes itself while its save is pending", () => {
  it.each(screens)("%s", async (kind, element, button) => {
    let answer: (state: unknown) => void = () => undefined;
    action.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(element);
    if (kind === "menu") {
      fireEvent.change(screen.getByLabelText(en.onlineStoreNavigation.menuTitle), {
        target: { value: "عروض" },
      });
    }
    wake.mockClear();
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(wake).toHaveBeenCalledWith({ pending: true }, undefined));
    await act(async () => {
      answer(refused);
      await Promise.resolve();
    });
    expect((await screen.findAllByText("refused")).length).toBeGreaterThan(0);
    expect(wake).toHaveBeenLastCalledWith({ pending: false }, undefined);
  });
});

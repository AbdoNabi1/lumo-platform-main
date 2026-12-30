import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { emptyFormValues } from "@/lib/discounts/form";
import { en } from "@/messages/en";

/**
 * The wake-up itself, not a mock of it: while a save is pending it renders the screen again and
 * again, and neither the focus nor the typed text may move.
 */
const action = vi.hoisted(() => vi.fn());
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
/** The discount's code box and its radio button share a label. */
const TEXT_BOX = { selector: "input:not([type='radio'])" };
const screens = [
  ["brand", <BrandCreateForm key="b" t={en} />, en.brandCreateForm.name, en.brandCreateForm.submit],
  [
    "category",
    <CategoryCreateForm key="c" categories={[]} t={en} />,
    en.categoryCreateForm.name,
    en.categoryCreateForm.submit,
  ],
  [
    "collection",
    <CollectionCreateForm key="k" t={en} />,
    en.collections.form.title,
    en.collections.form.save,
  ],
  [
    "menu",
    <MenuEditor key="m" t={en} locale="en" menu={null} canEdit />,
    en.onlineStoreNavigation.menuTitle,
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
    en.discounts.form.code,
    en.discounts.form.save,
  ],
] as const;

beforeEach(() => {
  expect.hasAssertions();
  action.mockReset();
});

afterEach(() => vi.restoreAllMocks());

const pause = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

describe("a pending save woken for real", () => {
  it.each(screens)(
    "%s keeps the focus and what was typed",
    async (kind, element, label, button) => {
      let answer: (state: unknown) => void = () => undefined;
      action.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      render(element);
      const box = screen.getByLabelText(label, TEXT_BOX) as HTMLInputElement;
      fireEvent.change(box, { target: { value: "SAVE10" } });
      const typed = box.value;
      expect(typed).not.toBe("");
      box.focus();
      const timers = vi.spyOn(globalThis, "setTimeout");
      fireEvent.click(screen.getByRole("button", { name: button }));
      await pause(900);
      // The wake-up's own second delay: it has ticked at least once.
      expect(timers.mock.calls.filter(([, ms]) => ms === 500).length).toBeGreaterThan(0);
      expect(screen.getByLabelText(label, TEXT_BOX)).toBe(box);
      expect(document.activeElement).toBe(box);
      expect(box).toHaveValue(typed);
      // The three forms that send their boxes take no edit until the answer is here.
      if (["brand", "category", "collection"].includes(kind)) {
        expect(box).toHaveAttribute("readonly");
      }

      await act(async () => {
        answer(refused);
      });
      expect((await screen.findAllByText("refused")).length).toBeGreaterThan(0);
      expect(document.activeElement).toBe(box);
      expect(box).toHaveValue(typed);
    },
  );
});

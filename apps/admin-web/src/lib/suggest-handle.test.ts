import { describe, expect, it } from "vitest";
import { isMenuHandle } from "@platform/storefront-content";
import { suggestHandle } from "./suggest-handle";

const HANDLE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

describe("suggestHandle", () => {
  it.each([
    ["Summer Sale 2026!", "summer-sale-2026"],
    ["Men's T-Shirts", "mens-t-shirts"],
    ["  Café  Crème ", "cafe-creme"],
    ["", ""],
    ["   ", ""],
  ])("gives %j its own words: %j", (name, handle) => {
    expect(suggestHandle("collection", name)).toBe(handle);
  });

  it("gives an Arabic name the kind and a code, the same every time, whatever the spaces", () => {
    const handle = suggestHandle("category", "أحذية رجالي");
    expect(handle).toMatch(/^category-[a-z0-9]{7}$/);
    expect(suggestHandle("category", "  أحذية   رجالي ")).toBe(handle);
    // Pinned: another answer for the same name would let a form sent again after a release make a second record.
    expect(handle).toBe("category-0g30vqa");
  });

  it.each([
    ["another name", "أحذية حريمي", ""],
    ["another parent", "أحذية رجالي", "parent-1"],
  ])("tells %s apart", (_what, name, scope) => {
    expect(suggestHandle("category", name, { scope })).not.toBe(
      suggestHandle("category", "أحذية رجالي"),
    );
  });

  it("tells two mixed names with the same English part apart", () => {
    const shoes = suggestHandle("collection", "أحذية Nike");
    const bags = suggestHandle("collection", "شنط Nike");
    expect(shoes).toMatch(/^nike-[a-z0-9]{7}$/);
    expect(bags).toMatch(/^nike-[a-z0-9]{7}$/);
    expect(shoes).not.toBe(bags);
    expect(suggestHandle("collection", "صيف 2026")).toMatch(/^2026-[a-z0-9]{7}$/);
    expect(suggestHandle("collection", "صيف ٢٠٢٦")).not.toBe(
      suggestHandle("collection", "صيف ٢٠٢٥"),
    );
  });

  it("tells the same English name under two parents apart", () => {
    const men = suggestHandle("category", "Shoes", { scope: "men" });
    expect(men).toMatch(/^shoes-[a-z0-9]{7}$/);
    expect(suggestHandle("category", "Shoes", { scope: "women" })).not.toBe(men);
    expect(suggestHandle("category", "Shoes")).toBe("shoes");
  });

  it("never suggests a reserved handle, and always one that a menu can hold", () => {
    const reserved = ["footer", "new"];
    expect(suggestHandle("menu", "Footer", { reserved })).toMatch(/^footer-[a-z0-9]{7}$/);
    const long = "very long menu title ".repeat(6);
    expect(suggestHandle("menu", `${long}one`)).not.toBe(suggestHandle("menu", `${long}two`));
    for (const name of ["عروض", "New", long, "😀", "—", "a - b", "-ع-", "ﷺ", "x".repeat(300)]) {
      const handle = suggestHandle("menu", name, { reserved });
      expect(handle).toMatch(HANDLE);
      expect(isMenuHandle(handle)).toBe(true);
    }
  });

  it("gives 5,000 Arabic names 5,000 handles", () => {
    const handles = new Set(
      Array.from({ length: 5000 }, (_, i) => suggestHandle("category", `قسم رقم ${i} ع`)),
    );
    expect(handles.size).toBe(5000);
  });
});

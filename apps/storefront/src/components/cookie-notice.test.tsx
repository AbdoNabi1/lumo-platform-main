import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { CookieNotice } from "./cookie-notice";

function clearNoticeCookie(): void {
  document.cookie = "_mb_notice=; Max-Age=0; Path=/";
}

beforeEach(() => {
  expect.hasAssertions();
  clearNoticeCookie();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearNoticeCookie();
});

describe("CookieNotice (cookie notice, Tracking P2-D12)", () => {
  it("is a labelled region with the message and exactly one button, OK, and no reject", () => {
    render(<CookieNotice t={en} privacyHref={null} />);
    const region = screen.getByRole("region", { name: en.cookieNotice.label });
    expect(region).toHaveTextContent(en.cookieNotice.message);
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("OK");
    expect(screen.queryByRole("button", { name: /reject|decline|refuse|deny/i })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("is not a modal: no dialog role, no aria-modal, no focus trap or autofocus", () => {
    const { container } = render(
      <>
        <a href="/outside">outside</a>
        <CookieNotice t={en} privacyHref="/policies/privacy" />
      </>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(container.querySelector("[aria-modal]")).toBeNull();
    expect(container.querySelector("[tabindex]")).toBeNull();
    // Nothing stole the focus: the page keeps it.
    expect(document.activeElement).toBe(document.body);
    // And focus can leave: the page's own link is still reachable and focusable.
    screen.getByRole("link", { name: "outside" }).focus();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "outside" }));
  });

  it("links to the store privacy page when it has one, and shows no link when it does not", () => {
    const { unmount } = render(<CookieNotice t={en} privacyHref="/policies/privacy-policy" />);
    expect(screen.getByRole("link", { name: en.cookieNotice.privacyLink })).toHaveAttribute(
      "href",
      "/policies/privacy-policy",
    );
    unmount();
    render(<CookieNotice t={en} privacyHref={null} />);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("OK sets _mb_notice=1 for 400 days (path /, SameSite=Lax) and hides the notice", () => {
    const assigned: string[] = [];
    const real = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
    expect(real).toBeDefined();
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => real?.get?.call(document) as string,
      set: (value: string) => {
        assigned.push(value);
        real?.set?.call(document, value);
      },
    });
    try {
      render(<CookieNotice t={en} privacyHref={null} />);
      fireEvent.click(screen.getByRole("button", { name: "OK" }));

      expect(assigned).toEqual(["_mb_notice=1; Max-Age=34560000; Path=/; SameSite=Lax"]);
      expect(document.cookie).toContain("_mb_notice=1");
      expect(screen.queryByRole("region")).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
    } finally {
      Reflect.deleteProperty(document, "cookie");
    }
  });

  it("adds Secure to the cookie in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    const assigned: string[] = [];
    const real = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => real?.get?.call(document) as string,
      set: (value: string) => {
        assigned.push(value);
      },
    });
    try {
      render(<CookieNotice t={en} privacyHref={null} />);
      fireEvent.click(screen.getByRole("button", { name: "OK" }));
      expect(assigned).toEqual(["_mb_notice=1; Max-Age=34560000; Path=/; SameSite=Lax; Secure"]);
    } finally {
      Reflect.deleteProperty(document, "cookie");
    }
  });

  it("renders nothing when this browser already pressed OK", () => {
    document.cookie = "_mb_notice=1; Path=/";
    const { container } = render(<CookieNotice t={en} privacyHref={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("the OK button is a real button a keyboard reaches and activates", () => {
    render(<CookieNotice t={en} privacyHref={null} />);
    const ok = screen.getByRole("button", { name: "OK" });
    expect(ok.tagName).toBe("BUTTON");
    expect(ok).toHaveAttribute("type", "button");
    expect(ok).not.toHaveAttribute("tabindex");
    ok.focus();
    expect(document.activeElement).toBe(ok);
  });

  it("speaks Arabic from the storefront messages and uses no physical left/right classes (RTL)", () => {
    const { container } = render(
      <div dir="rtl">
        <CookieNotice t={ar} privacyHref="/policies/privacy" />
      </div>,
    );
    const region = screen.getByRole("region", { name: ar.cookieNotice.label });
    expect(region).toHaveTextContent(ar.cookieNotice.message);
    expect(screen.getByRole("button", { name: ar.cookieNotice.ok })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: ar.cookieNotice.privacyLink })).toBeInTheDocument();
    const classes = Array.from(container.querySelectorAll("[class]"))
      .map((element) => element.getAttribute("class") ?? "")
      .join(" ");
    expect(classes).not.toMatch(
      /(^|\s)-?(ml|mr|pl|pr|left|right|text-left|text-right|rounded-l|rounded-r)(-|\s|$)/,
    );
  });

  it("the English and Arabic copy are short and mention what the cookies are for", () => {
    expect(en.cookieNotice.message).toMatch(/cart/i);
    expect(en.cookieNotice.message).toMatch(/ads/i);
    expect(en.cookieNotice.message.length).toBeLessThan(120);
    expect(ar.cookieNotice.message).toContain("سلتك");
    expect(ar.cookieNotice.message).toContain("إعلاناتنا");
    expect(ar.cookieNotice.message.length).toBeLessThan(120);
  });
});

describe("CookieNotice: keyboard focus when it goes away (Sol C4)", () => {
  function page() {
    return (
      <>
        <main>
          <a href="/inside">inside</a>
        </main>
        <footer>
          <a href="#policy">policy</a>
        </footer>
        <CookieNotice t={en} privacyHref={null} />
      </>
    );
  }

  /** What a browser does for a focused button: key down, key up, and the click that follows. */
  function pressKey(button: HTMLElement, key: "Enter" | " "): void {
    fireEvent.keyDown(button, { key });
    fireEvent.keyUp(button, { key });
    fireEvent.click(button);
  }

  it("pressing Enter on OK moves focus to the footer, which stays on the page", () => {
    const { container } = render(page());
    const ok = screen.getByRole("button", { name: "OK" });
    ok.focus();
    expect(ok).toHaveFocus();

    pressKey(ok, "Enter");

    expect(screen.queryByRole("region")).toBeNull();
    const footer = container.querySelector("footer");
    expect(footer).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
    expect(footer).toHaveAttribute("tabindex", "-1");
  });

  it("Space works the same way", () => {
    const { container } = render(page());
    const ok = screen.getByRole("button", { name: "OK" });
    ok.focus();

    pressKey(ok, " ");

    expect(container.querySelector("footer")).toHaveFocus();
  });

  it("falls back to the main content when the page has no footer", () => {
    const { container } = render(
      <>
        <main>
          <a href="/inside">inside</a>
        </main>
        <CookieNotice t={en} privacyHref={null} />
      </>,
    );
    const ok = screen.getByRole("button", { name: "OK" });
    ok.focus();

    pressKey(ok, "Enter");

    expect(container.querySelector("main")).toHaveFocus();
  });

  it("keeps a tabindex the target already has", () => {
    const { container } = render(
      <>
        <footer ref={(element) => element?.setAttribute("tabindex", "0")}>
          <a href="#policy">policy</a>
        </footer>
        <CookieNotice t={en} privacyHref={null} />
      </>,
    );
    const ok = screen.getByRole("button", { name: "OK" });
    ok.focus();

    pressKey(ok, "Enter");

    expect(container.querySelector("footer")).toHaveFocus();
    expect(container.querySelector("footer")).toHaveAttribute("tabindex", "0");
  });

  it("focus on the privacy link inside the notice also moves on when OK is pressed from there", () => {
    const { container } = render(
      <>
        <footer>
          <a href="/x">x</a>
        </footer>
        <CookieNotice t={en} privacyHref="/policies/privacy" />
      </>,
    );
    screen.getByRole("link", { name: en.cookieNotice.privacyLink }).focus();

    fireEvent.click(screen.getByRole("button", { name: "OK" }));

    expect(container.querySelector("footer")).toHaveFocus();
  });

  it("leaves focus alone when it was somewhere else (a mouse user, another control)", () => {
    render(page());
    const link = screen.getByRole("link", { name: "inside" });
    link.focus();

    fireEvent.click(screen.getByRole("button", { name: "OK" }));

    expect(screen.queryByRole("region")).toBeNull();
    expect(link).toHaveFocus();
  });

  it("never takes focus on mount and sets no tabindex until it is dismissed", () => {
    const { container } = render(page());
    expect(document.activeElement).toBe(document.body);
    expect(container.querySelector("[tabindex]")).toBeNull();
  });
});

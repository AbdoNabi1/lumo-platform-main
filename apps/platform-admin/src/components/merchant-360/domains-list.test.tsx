import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { DOMAINS } from "@/test/merchant-360-fixture";
import { DomainsList } from "./domains-list";

beforeEach(() => {
  expect.hasAssertions();
});

function rowOf(host: string): HTMLElement {
  const row = screen.getByText(host).closest("li");
  if (row === null) throw new Error(`no list item for ${host}`);
  return row;
}

describe("DomainsList ok", () => {
  it("lists every host inside <bdi dir=auto>", () => {
    render(<DomainsList domains={{ status: "ok", value: DOMAINS }} t={en} />);
    for (const { host } of DOMAINS) {
      expect(screen.getByText(host).closest("bdi"), host).toHaveAttribute("dir", "auto");
    }
    expect(screen.getAllByRole("listitem")).toHaveLength(DOMAINS.length);
  });

  it("marks the primary domain with the word Primary, not colour alone", () => {
    render(<DomainsList domains={{ status: "ok", value: DOMAINS }} t={en} />);
    expect(
      within(rowOf("alpha-store.morbeh.store")).getByText(en.merchant360.domains.primary),
    ).toBeVisible();
    expect(within(rowOf("shop.alpha.test")).queryByText(en.merchant360.domains.primary)).toBeNull();
    expect(screen.getAllByText(en.merchant360.domains.primary)).toHaveLength(1);
  });

  it("says Verified or Not verified in words on every row", () => {
    render(<DomainsList domains={{ status: "ok", value: DOMAINS }} t={en} />);
    expect(
      within(rowOf("alpha-store.morbeh.store")).getByText(en.merchant360.domains.verified),
    ).toBeVisible();
    expect(
      within(rowOf("shop.alpha.test")).getByText(en.merchant360.domains.verified),
    ).toBeVisible();
    const pending = within(rowOf("old.alpha.test"));
    expect(pending.getByText(en.merchant360.domains.notVerified)).toBeVisible();
    expect(pending.queryByText(en.merchant360.domains.verified)).toBeNull();
  });

  it("names the kind of each domain in words", () => {
    render(<DomainsList domains={{ status: "ok", value: DOMAINS }} t={en} />);
    expect(
      within(rowOf("alpha-store.morbeh.store")).getByText(en.merchant360.domains.platform),
    ).toBeVisible();
    expect(within(rowOf("old.alpha.test")).getByText(en.merchant360.domains.custom)).toBeVisible();
  });

  it("renders the Arabic words for primary and not verified", () => {
    render(<DomainsList domains={{ status: "ok", value: DOMAINS }} t={ar} />);
    expect(
      within(rowOf("alpha-store.morbeh.store")).getByText(ar.merchant360.domains.primary),
    ).toBeVisible();
    expect(
      within(rowOf("old.alpha.test")).getByText(ar.merchant360.domains.notVerified),
    ).toBeVisible();
  });

  it("says there are no domains for an ok empty list (a real answer, not a failure)", () => {
    const { container } = render(<DomainsList domains={{ status: "ok", value: [] }} t={en} />);
    expect(container).toHaveTextContent(en.merchant360.domains.empty);
    expect(screen.queryByRole("listitem")).toBeNull();
    expect(container).not.toHaveTextContent(en.states.unavailable.label);
  });
});

describe("DomainsList unavailable", () => {
  it("shows the unavailable label, never 'no domains'", () => {
    const { container } = render(
      <DomainsList domains={{ status: "unavailable", reason: "read_failed" }} t={en} />,
    );
    expect(container).toHaveTextContent(en.states.unavailable.label);
    expect(container).toHaveTextContent(en.states.unavailable.readFailed);
    expect(container).not.toHaveTextContent(en.merchant360.domains.empty);
    expect(screen.queryByRole("listitem")).toBeNull();
  });
});

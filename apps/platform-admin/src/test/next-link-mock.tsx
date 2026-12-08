import type { ComponentProps, ReactElement } from "react";
import { expect, vi } from "vitest";

/**
 * A test double for `next/link` that is distinguishable from a plain anchor.
 *
 * Install it with `vi.mock("next/link", () => import("@/test/next-link-mock"))`. Every rendered
 * `<Link>` becomes `<a data-next-link href=...>` and is recorded in `linkSpy`, so a test can tell
 * a real navigation Link from a plain `<a>` (the sign-out control must be the latter: Link
 * prefetches, and prefetching `/logout` would end the session).
 */
export const linkSpy = vi.fn<(props: { href: string }) => void>();

export default function LinkMock({
  children,
  href,
  ...rest
}: ComponentProps<"a"> & { href: string }): ReactElement {
  linkSpy({ href });
  return (
    <a data-next-link="" href={href} {...rest}>
      {children}
    </a>
  );
}

/** Every sign-out anchor under `root` is a plain `<a>`: not a marked Link, never rendered via Link. */
export function expectPlainSignOutAnchors(root: ParentNode, expectedCount: number): void {
  const anchors = [...root.querySelectorAll<HTMLAnchorElement>('a[href="/logout"]')];
  expect(anchors).toHaveLength(expectedCount);
  for (const anchor of anchors) {
    expect(anchor.tagName).toBe("A");
    expect(anchor).not.toHaveAttribute("data-next-link");
  }
  expect(linkSpy.mock.calls.filter(([props]) => props.href === "/logout")).toEqual([]);
}

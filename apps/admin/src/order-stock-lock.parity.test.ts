import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ORDER_NOT_OPEN_EVENT_TYPES } from "@platform/db";
import { isOpenOrder } from "@platform/orders";
import { beforeEach, describe, expect, it } from "vitest";

/**
 * `lockOrderForStock` (`@platform/db`) decides "open" with raw SQL over `ORDER_NOT_OPEN_EVENT_TYPES`, because
 * `packages/db` cannot import `@platform/orders`. This read-only parity test pins that list to the domain's
 * `isOpenOrder` for EVERY `OrderEventType` — the union is read from the Orders source, so adding an event type there
 * makes this test judge it instead of silently drifting.
 */
function orderEventTypes(): readonly string[] {
  const source = readFileSync(
    fileURLToPath(new URL("../../../services/orders/src/domain/order-event.ts", import.meta.url)),
    "utf8",
  );
  const union = /export type OrderEventType =([^;]+);/.exec(source)?.[1];
  if (union === undefined) throw new Error("OrderEventType union not found in order-event.ts");
  return [...union.matchAll(/"([a-z_]+)"/g)].map((match) => match[1] ?? "");
}

beforeEach(() => {
  expect.hasAssertions();
});

describe("ORDER_NOT_OPEN_EVENT_TYPES ⇔ isOpenOrder", () => {
  const types = orderEventTypes();

  it("reads the whole Orders event vocabulary (guards the parser itself)", () => {
    expect(types).toEqual(expect.arrayContaining(["placed", "created", "cancelled", "closed"]));
    expect(new Set(types).size).toBe(types.length);
    expect(types.length).toBeGreaterThanOrEqual(21);
  });

  it.each(types)("%s: not-open in SQL ⇔ not-open in the domain", (type) => {
    const sqlNotOpen = (ORDER_NOT_OPEN_EVENT_TYPES as readonly string[]).includes(type);
    expect(isOpenOrder([{ type } as never])).toBe(!sqlNotOpen);
  });

  it("no SQL type is unknown to the domain", () => {
    for (const type of ORDER_NOT_OPEN_EVENT_TYPES) expect(types).toContain(type);
  });
});

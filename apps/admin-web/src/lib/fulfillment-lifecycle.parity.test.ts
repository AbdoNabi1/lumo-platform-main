import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  advanceableFulfillmentStatusesFrom,
  FULFILLMENT_LIFECYCLE_TRANSITIONS,
} from "./fulfillment-lifecycle";

beforeEach(() => {
  expect.hasAssertions();
});

/**
 * Read-only source parity (wave 3b-1b, Sol review 1 #12): the web's hand-kept copy of the fulfillment
 * lifecycle is compared with the BACKEND'S OWN SOURCE, read as plain text. admin-web may never import a
 * service (`apps/*` -> `services/*` is an architecture violation), and a test that compared two copies of
 * the same mistake would prove nothing; reading the file is not a module edge, so `pnpm arch` stays green.
 * The test therefore fails the day somebody adds, removes or renames an edge in the backend without
 * updating `lib/fulfillment-lifecycle.ts`.
 */
const SOURCE_PATH = path.resolve(
  __dirname,
  "../../../../services/fulfillment/src/domain/value-objects/fulfillment-status.ts",
);

function backendSource(): string {
  return readFileSync(SOURCE_PATH, "utf8");
}

/** The text between the opening `{` of `const TRANSITIONS … = {` and its closing `};`. */
function transitionsBlock(source: string): string {
  const start = source.search(/\bconst TRANSITIONS\b[^=]*=\s*\{/);
  if (start < 0) throw new Error("`const TRANSITIONS` not found in fulfillment-status.ts");
  const open = source.indexOf("{", source.indexOf("=", start));
  const close = source.indexOf("\n};", open);
  if (close < 0) throw new Error("the end of `const TRANSITIONS` was not found");
  return source.slice(open + 1, close);
}

/** `status: ["a", "b"],` lines of the block -> `{ status: ["a", "b"] }`; comments are not entries. */
function parseTransitions(block: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const line of block.split(/\r?\n/)) {
    if (/^\s*\/\//.test(line)) continue;
    const match = /^\s*(\w+):\s*\[(.*?)\]/.exec(line);
    if (match === null) continue;
    const key = match[1] as string;
    if (key in result) throw new Error(`duplicate transitions entry for ${key}`);
    result[key] = [...(match[2] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
  }
  return result;
}

/** The members of `type FulfillmentStatusValue = | "a" | "b" …;`. */
function statusUnion(source: string): string[] {
  const match = /export type FulfillmentStatusValue\s*=([\s\S]*?);/.exec(source);
  if (match === null)
    throw new Error("`FulfillmentStatusValue` not found in fulfillment-status.ts");
  return [...(match[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
}

function edges(table: Readonly<Record<string, readonly string[]>>): string[] {
  return Object.entries(table).flatMap(([from, targets]) =>
    targets.map((to) => `${from} -> ${to}`),
  );
}

describe("the backend source is parsed as text (no service import)", () => {
  it("finds the table and the status union, and parses a real, non-trivial number of edges", () => {
    const source = backendSource();
    const backend = parseTransitions(transitionsBlock(source));
    expect(Object.keys(backend).length).toBe(18);
    expect(edges(backend).length).toBeGreaterThanOrEqual(25);
    expect(backend["closed"]).toEqual([]);
    expect(statusUnion(source)).toHaveLength(18);
  });

  it("this file imports nothing from services/*", () => {
    const self = readFileSync(__filename, "utf8");
    const importLines = self
      .split(/\r?\n/)
      .filter((line) => /^\s*(import|export)\b.*\bfrom\b/.test(line));
    for (const line of importLines) expect(line).not.toMatch(/services\//);
    expect(importLines.length).toBeGreaterThan(0);
  });

  it("the parser handles comments, empty targets and CRLF, and refuses a duplicate key", () => {
    const block = [
      '  // a: ["not", "an", "entry"],',
      '  created: ["a", "b"],\r',
      "  closed: [],",
      "  // Wave note: with a colon",
      '  x_y: ["z"],',
    ].join("\n");
    expect(parseTransitions(block)).toEqual({ created: ["a", "b"], closed: [], x_y: ["z"] });
    expect(() => parseTransitions('a: ["x"],\n a: ["y"],')).toThrow(/duplicate/);
  });

  it("reaching the block fails loudly if the declaration is renamed", () => {
    expect(() => transitionsBlock("const OTHER = {\n};")).toThrow(/TRANSITIONS/);
  });
});

describe("FULFILLMENT_LIFECYCLE_TRANSITIONS equals the backend's TRANSITIONS", () => {
  const source = backendSource();
  const backend = parseTransitions(transitionsBlock(source));

  it("has exactly the backend's status keys, and they are the backend's status union", () => {
    expect(Object.keys(FULFILLMENT_LIFECYCLE_TRANSITIONS).sort()).toEqual(
      Object.keys(backend).sort(),
    );
    expect(Object.keys(backend).sort()).toEqual(statusUnion(source).sort());
  });

  it("has exactly the backend's edges — missing and extra ones are listed", () => {
    const web = new Set(edges(FULFILLMENT_LIFECYCLE_TRANSITIONS));
    const real = new Set(edges(backend));
    const missing = [...real].filter((edge) => !web.has(edge));
    const extra = [...web].filter((edge) => !real.has(edge));
    expect({ missingFromWeb: missing, extraInWeb: extra }).toEqual({
      missingFromWeb: [],
      extraInWeb: [],
    });
  });

  it("keeps each status's targets in the backend's order (the dropdown shows them in that order)", () => {
    for (const [from, targets] of Object.entries(backend)) {
      expect(FULFILLMENT_LIFECYCLE_TRANSITIONS[from], `targets of ${from}`).toEqual(targets);
    }
  });

  it("includes the new manual edge packing_completed -> shipment_dispatched and the four edges that had drifted", () => {
    const web = edges(FULFILLMENT_LIFECYCLE_TRANSITIONS);
    for (const edge of [
      "packing_completed -> shipment_dispatched",
      "shipment_created -> packing_completed",
      "tracking_assigned -> packing_completed",
      "in_transit -> returned",
      "out_for_delivery -> returned",
    ]) {
      expect(web, edge).toContain(edge);
    }
  });

  it("every status is reachable from created", () => {
    const seen = new Set<string>(["created"]);
    const queue = ["created"];
    while (queue.length > 0) {
      const from = queue.shift() as string;
      for (const to of FULFILLMENT_LIFECYCLE_TRANSITIONS[from] ?? []) {
        if (!seen.has(to)) {
          seen.add(to);
          queue.push(to);
        }
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(FULFILLMENT_LIFECYCLE_TRANSITIONS).sort());
  });

  it("every target is itself a status (no dangling edge)", () => {
    const known = new Set(Object.keys(FULFILLMENT_LIFECYCLE_TRANSITIONS));
    for (const [from, targets] of Object.entries(FULFILLMENT_LIFECYCLE_TRANSITIONS)) {
      for (const to of targets) expect(known.has(to), `${from} -> ${to}`).toBe(true);
    }
  });
});

describe("what the advance dropdown offers once the table is complete", () => {
  it("offers nothing at the carrier-managed and dispatch-entry statuses (the carrier and the dialog own them)", () => {
    expect(advanceableFulfillmentStatusesFrom("packing_completed")).toEqual([]);
    expect(advanceableFulfillmentStatusesFrom("shipment_created")).toEqual([]);
    expect(advanceableFulfillmentStatusesFrom("tracking_assigned")).toEqual([]);
  });

  it("offers the carrier-observation edges the backend now allows from a parcel in motion", () => {
    expect(advanceableFulfillmentStatusesFrom("in_transit")).toEqual([
      "out_for_delivery",
      "delivery_failed",
      "returned",
    ]);
    expect(advanceableFulfillmentStatusesFrom("out_for_delivery")).toEqual([
      "delivered",
      "delivery_failed",
      "returned",
    ]);
  });

  it("never offers a status the backend refuses through the generic route (shipment_created, tracking_assigned, and dispatch from packing_completed)", () => {
    for (const from of Object.keys(FULFILLMENT_LIFECYCLE_TRANSITIONS)) {
      const offered = advanceableFulfillmentStatusesFrom(from);
      expect(offered, from).not.toContain("shipment_created");
      expect(offered, from).not.toContain("tracking_assigned");
      if (from === "packing_completed") expect(offered).not.toContain("shipment_dispatched");
    }
  });
});

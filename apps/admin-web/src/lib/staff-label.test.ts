import { describe, expect, it } from "vitest";
import { staffLabel } from "./staff-label";

describe("staffLabel", () => {
  it.each<[string | null | undefined, string | null | undefined, string | null]>([
    ["Amira", undefined, "Amira"],
    ["  Amira  ", "staff-1", "Amira"],
    ["عمر", "staff-1", "عمر"],
    [undefined, "staff-1", null],
    [null, null, null],
    ["", "staff-1", null],
    ["   ", undefined, null],
    ["amira@example.test", undefined, null],
    ["Amira <amira@example.test>", "staff-1", null],
    ["staff-1", "staff-1", null],
    [" staff-1 ", "staff-1", null],
    // with no id to compare, a name is only judged by itself
    ["staff-1", null, "staff-1"],
  ])("%j for %j is %j", (label, actorId, shown) => {
    expect(staffLabel(label, actorId)).toBe(shown);
  });
});

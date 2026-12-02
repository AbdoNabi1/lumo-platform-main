import { beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "@platform/utils";
import { fid, FIXED_NOW } from "../testing/stock-fixtures";
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
  HISTORY_CURSOR_MAX_LENGTH,
} from "./history-cursor";

beforeEach(() => {
  expect.hasAssertions();
});

const b64 = (value: unknown): string =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8").toString(
    "base64url",
  );

describe("history cursor", () => {
  it("round-trips createdAt and id", () => {
    const cursor = encodeHistoryCursor({ createdAt: FIXED_NOW, id: fid(0x305) });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const decoded = decodeHistoryCursor(cursor);
    expect(decoded).toEqual({
      ok: true,
      value: { createdAt: FIXED_NOW.toISOString(), id: fid(0x305) },
    });
  });

  it("rejects non-base64url, non-JSON, extra or missing keys, a non-round-tripping date, a non-UUID id and > 200 chars (each → ValidationError field after)", () => {
    const good = { c: FIXED_NOW.toISOString(), i: fid(0x305) };
    const bad: string[] = [
      "",
      "not base64url!!",
      "abc+def/ghi=",
      b64("not json"),
      b64("[1,2]"),
      b64("null"),
      b64({ c: good.c }),
      b64({ i: good.i }),
      b64({ ...good, extra: 1 }),
      b64({ c: "2026-12-02", i: good.i }),
      b64({ c: "2026-12-02T10:00:00Z", i: good.i }),
      b64({ c: 1764669600000, i: good.i }),
      b64({ c: good.c, i: "not-a-uuid" }),
      b64({ c: good.c, i: 7 }),
      `${encodeHistoryCursor({ createdAt: FIXED_NOW, id: fid(1) })}x`,
      "A".repeat(HISTORY_CURSOR_MAX_LENGTH + 1),
      b64({ c: good.c, i: good.i, pad: "x".repeat(HISTORY_CURSOR_MAX_LENGTH) }),
    ];
    for (const raw of bad) {
      const decoded = decodeHistoryCursor(raw);
      expect(decoded.ok, raw).toBe(false);
      if (decoded.ok) continue;
      expect(decoded.error).toBeInstanceOf(ValidationError);
      expect((decoded.error as ValidationError).fields.map((f) => f.field)).toEqual(["after"]);
    }
  });

  it("accepts an uppercase UUID and keeps it", () => {
    const id = fid(0x2ab).toUpperCase();
    const decoded = decodeHistoryCursor(b64({ c: FIXED_NOW.toISOString(), i: id }));
    expect(decoded.ok && decoded.value.id).toBe(id);
  });
});

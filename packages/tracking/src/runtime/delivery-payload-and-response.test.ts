/**
 * Review findings B5 and B6 through the real pipeline.
 *
 * B5: a dead letter holds the payload's bytes; those must be UTF-8, so Arabic and astral characters decode to
 * exactly the JSON that was recorded — for a permanent refusal AND for a delivery that ran out of vendor window.
 * B6: a TikTok HTTP 200 with a nonzero `code` is a refusal in LIVE delivery too (initial and durable), with the
 * transient codes parked and retried.
 */

import { beforeEach, describe, expect, it } from "vitest";

import { deadLetterDelivery } from "../delivery/delivery-pipeline";
import {
  destination,
  envelope,
  EVENT_ID,
  EVENT_TIME_MS,
  HOUR,
  GA4,
  META,
  MINUTE,
  T0,
  world,
} from "./testing/retry-world";

beforeEach(() => {
  expect.hasAssertions();
});

const decode = (bytes: Uint8Array): string =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);

describe("dead-letter payload bytes are UTF-8 (B5)", () => {
  const payload = {
    user_data: { ct: "القاهرة", st: "الجيزة" },
    note: "مرحبا 😀 𝒳 — café",
    n: 3,
  };

  it("round-trips Arabic and non-BMP text exactly", async () => {
    const rows: { value: Uint8Array }[] = [];
    await deadLetterDelivery(
      { add: (entry) => (rows.push(entry), Promise.resolve()) },
      {
        envelope: envelope(),
        destination: "ga4.mp.shop",
        payload,
        attempts: 1,
        error: "x",
        failedAt: "2026-11-29T00:00:00.000Z",
      },
    );
    const decoded = decode(rows[0]!.value);
    expect(decoded).toBe(JSON.stringify(payload));
    expect(JSON.parse(decoded)).toEqual(payload);
    // a code unit above 0xFF takes two or more bytes now, instead of being truncated to one
    expect(rows[0]!.value.length).toBeGreaterThan(JSON.stringify(payload).length);
  });

  /** An envelope whose page address (which both vendors' payloads carry) is Arabic with an emoji. */
  const arabicEnvelope = () => {
    const base = envelope();
    return {
      ...base,
      context: { ...base.context, page: { url: "https://clinic.example/عروض/خصم-😀" } },
    } as typeof base;
  };

  it("a permanent refusal dead-letters the recorded payload verbatim", async () => {
    const w = world([META]);
    w.replies.push({ status: 400 });
    const out = await w.ingest(arabicEnvelope());

    const stored = JSON.stringify(out.record.destinationHistory[0]?.renderedPayload);
    expect(stored).toContain("عروض");
    expect(w.deadLetters).toHaveLength(1);
    expect(decode(w.deadLetters[0]!.value)).toBe(stored);
  });

  it("a delivery that exhausts its durable window dead-letters the recorded payload verbatim", async () => {
    const w = world([GA4]);
    w.replies.push({ status: 503 }, { status: 503 });
    const out = await w.ingest(arabicEnvelope());
    expect(w.deadLetters).toEqual([]);
    const stored = JSON.stringify(out.record.destinationHistory[0]?.renderedPayload);
    expect(stored).toContain("عروض");

    // 73 hours on, past GA4's 72-hour window: the sweeper ends the row and keeps the payload for an operator
    w.setNow(EVENT_TIME_MS + 73 * HOUR);
    expect(await w.sweep()).toMatchObject({ claimed: 1, deadLettered: 1 });
    expect(w.deadLetters).toHaveLength(1);
    expect(decode(w.deadLetters[0]!.value)).toBe(stored);
    expect(JSON.parse(decode(w.deadLetters[0]!.value))).toEqual(
      out.record.destinationHistory[0]?.renderedPayload,
    );
  });
});

describe("a TikTok 200 with a nonzero code is a refusal in live delivery (B6)", () => {
  const TIKTOK = destination(
    "tiktok.events.shop",
    "tiktok",
    "tiktok.events.v1_3",
    "PIXEL123",
    "https://business-api.tiktok.com/open_api/v1.3/event/track/",
  );

  it("initial delivery: code 40002 is dead-lettered at once, no retry, no leaked vendor text", async () => {
    const w = world([TIKTOK]);
    w.replies.push({ status: 200, body: { code: 40002, message: "invalid request" } });
    const out = await w.ingest();

    expect(w.calls).toHaveLength(1); // a permanent refusal is not retried in-process
    expect(w.deadLetters).toHaveLength(1);
    expect(w.deadLetters[0]?.error).toBe("vendor rejected the event (code 40002)");
    expect(w.queue.only()).toMatchObject({ status: "dead_lettered" });
    expect(out.record.destinationHistory[0]?.status).toBe("dead_lettered");
    expect(out.record.destinationHistory[0]?.attempts.at(-1)).toMatchObject({
      outcome: "permanent_failure",
      error: "vendor rejected the event (code 40002)",
    });
  });

  it("initial delivery: a transient code (rate limit 40100) is parked, then the durable retry delivers on code 0", async () => {
    const w = world([TIKTOK]);
    w.replies.push({ status: 200, body: { code: 40100 } }, { status: 200, body: { code: 40100 } });
    const out = await w.ingest();
    expect(w.deadLetters).toEqual([]);
    expect(out.record.destinationHistory[0]?.status).toBe("retrying");
    expect(w.queue.only()).toMatchObject({ status: "pending", attempts: 1 });

    w.setNow(T0 + 2 * MINUTE);
    w.replies.push({ status: 200, body: { code: 0, message: "OK" } });
    expect(await w.sweep()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(w.queue.only().status).toBe("delivered");
    expect(w.calls[0]?.url).toBe(w.calls[2]?.url); // the same endpoint, the same event
  });

  it("durable delivery: a permanent code on a retry dead-letters the row with the reason", async () => {
    const w = world([TIKTOK]);
    w.replies.push({ status: 503 }, { status: 503 });
    await w.ingest();

    w.setNow(T0 + 2 * MINUTE);
    w.replies.push({ status: 200, body: { code: 40002 } });
    expect(await w.sweep()).toMatchObject({ claimed: 1, deadLettered: 1 });
    expect(w.queue.only()).toMatchObject({ status: "dead_lettered" });
    expect(w.queue.only().reason).toBe("permanent_refusal: vendor rejected the event (code 40002)");
  });

  it("code 0 is delivered", async () => {
    const w = world([TIKTOK]);
    w.replies.push({ status: 200, body: { code: 0 } });
    const out = await w.ingest();
    expect(out.record.destinationHistory[0]?.status).toBe("delivered");
    expect(w.queue.only().status).toBe("delivered");
    expect(EVENT_ID).toBe(w.queue.only().eventId);
  });
});

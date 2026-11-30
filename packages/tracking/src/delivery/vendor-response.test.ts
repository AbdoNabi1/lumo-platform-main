/**
 * Review finding B6: ONE reading of a vendor's answer, shared by live delivery and the test-event sender (both go
 * through `HttpJsonAdapter`). A TikTok HTTP 200 whose body carries a nonzero `code` is a refusal, not a delivery.
 */

import { beforeEach, describe, expect, it } from "vitest";

import { HttpJsonAdapter, type HttpTransportPort } from "./adapters";
import type { DeliveryRequest } from "./destination";
import { classifyVendorResponse } from "./vendor-response";

beforeEach(() => {
  expect.hasAssertions();
});

const TIKTOK_URL = "https://business-api.tiktok.com/open_api/v1.3/event/track/";

describe("classifyVendorResponse", () => {
  it("TikTok: 200 with code 0 is accepted", () => {
    expect(
      classifyVendorResponse({
        platform: "tiktok",
        url: TIKTOK_URL,
        status: 200,
        body: { code: 0 },
      }),
    ).toEqual({ kind: "accepted" });
  });

  it("TikTok: 200 with no code, or a non-numeric one, is accepted (nothing to read)", () => {
    expect(classifyVendorResponse({ platform: "tiktok", url: TIKTOK_URL, status: 200 })).toEqual({
      kind: "accepted",
    });
    expect(
      classifyVendorResponse({
        platform: "tiktok",
        url: TIKTOK_URL,
        status: 200,
        body: { code: "40002" },
      }),
    ).toEqual({ kind: "accepted" });
  });

  it("TikTok: 200 with a nonzero validation or authorization code is rejected for good, with only the code in the reason", () => {
    const verdict = classifyVendorResponse({
      platform: "tiktok",
      url: TIKTOK_URL,
      status: 200,
      body: { code: 40002, message: "invalid request: token abc123 not allowed" },
    });
    expect(verdict).toEqual({
      kind: "rejected",
      retryable: false,
      reason: "vendor rejected the event (code 40002)",
    });
    expect(JSON.stringify(verdict)).not.toContain("abc123");
  });

  it.each([40100, 50000, 50002])("TikTok: code %i means try again later", (code) => {
    expect(
      classifyVendorResponse({ platform: "tiktok", url: TIKTOK_URL, status: 200, body: { code } }),
    ).toMatchObject({ kind: "rejected", retryable: true });
  });

  it("another platform's body is not read for a TikTok code", () => {
    expect(
      classifyVendorResponse({
        platform: "meta",
        url: "https://graph.facebook.com/v27.0/1/events",
        status: 200,
        body: { code: 40002 },
      }),
    ).toEqual({ kind: "accepted" });
  });

  it("GA4's debug endpoint rejects on validation messages; the live endpoint does not read them", () => {
    const body = { validationMessages: [{ fieldPath: "events[0]", description: "bad" }] };
    expect(
      classifyVendorResponse({
        platform: "ga4",
        url: "https://www.google-analytics.com/debug/mp/collect?measurement_id=G-1",
        status: 200,
        body,
      }),
    ).toMatchObject({ kind: "rejected", retryable: false });
    expect(
      classifyVendorResponse({
        platform: "ga4",
        url: "https://www.google-analytics.com/mp/collect?measurement_id=G-1",
        status: 200,
        body,
      }),
    ).toEqual({ kind: "accepted" });
  });

  it.each([
    [408, true],
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [401, false],
    [404, false],
  ])("an HTTP %i is retryable: %s", (status, retryable) => {
    expect(classifyVendorResponse({ platform: "meta", url: "https://x/", status })).toMatchObject({
      kind: "rejected",
      retryable,
    });
  });
});

describe("HttpJsonAdapter applies the classifier to every send", () => {
  function adapterAnswering(body: Record<string, unknown>, status = 200): HttpJsonAdapter {
    const http: HttpTransportPort = { send: () => Promise.resolve({ status, body }) };
    return new HttpJsonAdapter({ http, credentials: { resolve: () => Promise.resolve("sekret") } });
  }
  const request = (platform: string | undefined): DeliveryRequest => ({
    destination: "tiktok.events.shop",
    endpoint: {
      url: TIKTOK_URL,
      method: "POST",
      credentialRef: "conn://t-1/tiktok",
      auth: { kind: "header", name: "Access-Token" },
      timeoutMs: 5_000,
    },
    payload: { event: "Purchase" },
    dedupId: "ord_1",
    eventId: "e-1",
    ...(platform === undefined ? {} : { platform }),
  });

  it("an HTTP 200 + {code:40002} is NOT ok, not retryable, and says nothing but the code", async () => {
    const response = await adapterAnswering({
      code: 40002,
      message: "invalid request sekret",
    }).send(request("tiktok"));
    expect(response).toMatchObject({
      ok: false,
      retryable: false,
      statusCode: 200,
      error: "vendor rejected the event (code 40002)",
    });
    expect(JSON.stringify(response)).not.toContain("sekret");
  });

  it("an HTTP 200 + {code:40100} is retryable; {code:0} is delivered", async () => {
    expect(await adapterAnswering({ code: 40100 }).send(request("tiktok"))).toMatchObject({
      ok: false,
      retryable: true,
    });
    expect(await adapterAnswering({ code: 0 }).send(request("tiktok"))).toMatchObject({
      ok: true,
      retryable: false,
    });
  });

  it("a request without a platform is judged by HTTP status alone", async () => {
    expect(await adapterAnswering({ code: 40002 }).send(request(undefined))).toMatchObject({
      ok: true,
    });
  });
});

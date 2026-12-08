// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { GET } from "./route";

beforeEach(() => {
  expect.hasAssertions();
});

describe("GET /api/healthz", () => {
  it("answers 200 with { status: 'ok' }", async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("is JSON", () => {
    expect(GET().headers.get("content-type")).toContain("application/json");
  });
});

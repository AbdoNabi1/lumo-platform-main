import { describe, expect, it } from "vitest";
import { validateManualDispatch } from "./manual-dispatch";

function fieldsOf(result: ReturnType<typeof validateManualDispatch>): readonly string[] {
  return result.ok ? [] : result.error.fields.map((field) => field.field);
}

describe("validateManualDispatch", () => {
  it("trims each value and keeps only what the merchant gave", () => {
    expect.hasAssertions();
    const result = validateManualDispatch({
      carrierName: "  Local Courier ",
      trackingNumber: " TRK-1 ",
      trackingUrl: " https://track.example/TRK-1 ",
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.value.carrierName).toBe("Local Courier");
    expect(result.ok && result.value.trackingNumber?.value).toBe("TRK-1");
    expect(result.ok && result.value.trackingUrl).toBe("https://track.example/TRK-1");
  });

  it.each([
    ["no input at all", {}],
    ["empty strings", { carrierName: "", trackingNumber: "", trackingUrl: "" }],
    ["whitespace only", { carrierName: "   ", trackingNumber: "\t", trackingUrl: " " }],
    ["explicit undefined", { carrierName: undefined, trackingNumber: undefined }],
  ])("%s is all-absent and valid (nothing generated)", (_name, input) => {
    expect.hasAssertions();
    const result = validateManualDispatch(input);

    expect(result.ok).toBe(true);
    expect(result.ok && Object.keys(result.value)).toEqual([]);
  });

  it.each([
    ["carrier only", { carrierName: "DHL" }, ["carrierName"]],
    ["number only", { trackingNumber: "T-1" }, ["trackingNumber"]],
    ["url only", { trackingUrl: "http://t.example/1" }, ["trackingUrl"]],
  ])("stores %s independently of the others", (_name, input, keys) => {
    expect.hasAssertions();
    const result = validateManualDispatch(input);

    expect(result.ok && Object.keys(result.value)).toEqual(keys);
  });

  it.each([
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,<script>1</script>",
    "ftp://files.example/1",
    "file:///etc/passwd",
    "/relative/path",
    "track.example/1",
    "not a url",
  ])("refuses the unsafe or non-http link %s with a field error on trackingUrl", (url) => {
    expect.hasAssertions();
    const result = validateManualDispatch({ trackingUrl: url });

    expect(fieldsOf(result)).toEqual(["trackingUrl"]);
  });

  it("accepts http and https links", () => {
    expect.hasAssertions();
    expect(validateManualDispatch({ trackingUrl: "http://t.example/1" }).ok).toBe(true);
    expect(validateManualDispatch({ trackingUrl: "HTTPS://t.example/1?x=1#y" }).ok).toBe(true);
  });

  it("enforces the length limits: carrier 100, tracking number 100, URL 500", () => {
    expect.hasAssertions();
    expect(validateManualDispatch({ carrierName: "c".repeat(100) }).ok).toBe(true);
    expect(fieldsOf(validateManualDispatch({ carrierName: "c".repeat(101) }))).toEqual([
      "carrierName",
    ]);
    expect(validateManualDispatch({ trackingNumber: "n".repeat(100) }).ok).toBe(true);
    expect(fieldsOf(validateManualDispatch({ trackingNumber: "n".repeat(101) }))).toEqual([
      "trackingNumber",
    ]);
    const longPath = "p".repeat(500 - "https://t.example/".length);
    expect(validateManualDispatch({ trackingUrl: `https://t.example/${longPath}` }).ok).toBe(true);
    expect(
      fieldsOf(validateManualDispatch({ trackingUrl: `https://t.example/${longPath}x` })),
    ).toEqual(["trackingUrl"]);
  });

  it("reports every bad field at once", () => {
    expect.hasAssertions();
    const result = validateManualDispatch({
      carrierName: "c".repeat(101),
      trackingNumber: "n".repeat(101),
      trackingUrl: "javascript:1",
    });

    expect(fieldsOf(result)).toEqual(["carrierName", "trackingNumber", "trackingUrl"]);
  });
});

import { describe, expect, it } from "vitest";
import {
  EVENT_TYPE_PATTERN,
  JsonEventSerializer,
  MissingEnvelopeTenantError,
  readEnvelopeTenant,
  requireEnvelopeTenant,
  topicFor,
  type IntegrationEvent,
} from "./index";

const sample: IntegrationEvent<{ total: number }> = {
  messageId: "0190-aaa",
  type: "orders.order.placed",
  eventVersion: 1,
  aggregateId: "order-1",
  aggregateType: "order",
  occurredAt: "2026-06-29T00:00:00.000Z",
  correlationId: "corr-1",
  causationId: "cause-1",
  tenantId: "tenant-test",
  payload: { total: 4200 },
  metadata: { source: "checkout" },
};

describe("@platform/domain-events public API", () => {
  describe("tenant helpers", () => {
    it("readEnvelopeTenant returns the carried tenant, and null when it is missing", () => {
      expect(readEnvelopeTenant({ tenantId: "tenant-a" })).toBe("tenant-a");
      expect(readEnvelopeTenant({})).toBeNull();
    });

    it("requireEnvelopeTenant returns the tenant of a tenanted envelope", () => {
      expect(requireEnvelopeTenant(sample, "test-consumer")).toBe("tenant-test");
    });

    it("requireEnvelopeTenant throws MissingEnvelopeTenantError when no tenant is carried", () => {
      const untenanted = { type: "orders.order.placed", messageId: "0190-bbb" };
      expect(() => requireEnvelopeTenant(untenanted, "test-consumer")).toThrow(
        MissingEnvelopeTenantError,
      );
    });

    it("MissingEnvelopeTenantError is a named Error subclass", () => {
      const error = new MissingEnvelopeTenantError("test-consumer", {
        type: "orders.order.placed",
        messageId: "0190-bbb",
      });
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(MissingEnvelopeTenantError);
      expect(error.name).toBe("MissingEnvelopeTenantError");
      expect(error.message).toContain("0190-bbb");
    });
  });

  describe("topics", () => {
    it("EVENT_TYPE_PATTERN accepts a valid event type and rejects an invalid one", () => {
      expect(EVENT_TYPE_PATTERN.test("orders.order.placed")).toBe(true);
      expect(EVENT_TYPE_PATTERN.test("order.placed")).toBe(false);
    });

    it("topicFor builds a versioned topic whose type part matches EVENT_TYPE_PATTERN", () => {
      const topic = topicFor("orders.order.placed", 2);
      expect(topic).toBe("orders.order.placed.v2");
      expect(EVENT_TYPE_PATTERN.test(topic.replace(/\.v\d+$/, ""))).toBe(true);
    });
  });

  describe("JsonEventSerializer", () => {
    it("round-trips an envelope unchanged", () => {
      const serializer = new JsonEventSerializer();
      const serialized = serializer.serialize(sample);
      expect(serialized.type).toBe("orders.order.placed");
      expect(serialized.eventVersion).toBe(1);
      expect(serialized.data).toBeInstanceOf(Uint8Array);
      expect(serializer.deserialize<{ total: number }>(serialized)).toEqual(sample);
    });
  });
});

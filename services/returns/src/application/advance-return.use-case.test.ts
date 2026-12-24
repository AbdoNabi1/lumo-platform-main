import { beforeEach, describe, expect, it } from "vitest";
import { ReturnRefusalError } from "../domain/errors";
import { NAMED_ACTION_BY_EDGE } from "../domain/value-objects/named-return-actions";
import { RefundDecision } from "../domain/value-objects/refund-decision";
import type { ReturnStatusValue } from "../domain/value-objects/return-status";
import { acceptAll } from "../testing/accepted-return-fixture";
import {
  HARNESS_LINE_A,
  HARNESS_LINE_B,
  HARNESS_RETURN,
  HARNESS_STAFF,
  HARNESS_TENANT,
  lifecycleHarness,
} from "../testing/lifecycle-harness";
import { ScriptedPaymentsPort } from "../testing/scripted-payments-port";
import { AdvanceReturn } from "./return-lifecycle.use-cases";

type Harness = ReturnType<typeof lifecycleHarness>;

/** Builds the return at `status` through the real domain methods and saves it (version 1 for a seeded stage, more after). */
async function at(h: Harness, status: ReturnStatusValue): Promise<void> {
  switch (status) {
    case "requested":
    case "rma_generated":
    case "package_received":
    case "inspection_completed":
      await h.seed(status);
      return;
    case "approved":
    case "rejected": {
      await h.seed("requested");
      const rr = await h.load();
      if (status === "approved") rr.approve(h.ids.generate(), h.clock.now());
      else rr.reject(h.ids.generate(), h.clock.now(), "outside window");
      await h.repository.save(rr, HARNESS_TENANT);
      return;
    }
    case "items_rejected": {
      await h.seed("inspection_completed");
      const rr = await h.load();
      rr.rejectItems("damaged", h.ids.generate(), h.clock.now(), HARNESS_STAFF);
      await h.repository.save(rr, HARNESS_TENANT);
      return;
    }
    case "items_accepted":
    case "refund_requested":
    case "replacement_requested":
    case "repair_requested":
    case "closed": {
      await h.seed("inspection_completed");
      const rr = await h.load();
      acceptAll(
        rr,
        [
          { orderItemRef: HARNESS_LINE_A, disposition: "restock" },
          { orderItemRef: HARNESS_LINE_B, disposition: "discard" },
        ],
        h.ids,
        h.clock,
      );
      if (status !== "items_accepted") {
        const outcome =
          status === "refund_requested"
            ? "refund"
            : status === "closed"
              ? "repair"
              : status.replace("_requested", "");
        const decision =
          outcome === "refund"
            ? RefundDecision.create("refund", 500, "USD")
            : RefundDecision.create(outcome as "replacement" | "repair");
        if (!decision.ok) throw new Error("fixture");
        rr.decideResolution(decision.value, h.ids.generate(), h.clock.now());
      }
      if (status === "closed") rr.close(h.ids.generate(), h.clock.now());
      await h.repository.save(rr, HARNESS_TENANT);
      return;
    }
  }
}

/** Payments says every refund is paid; `close-refund-return.use-case.test.ts` covers the ones that are not. */
const paid = new ScriptedPaymentsPort();
paid.refunds = { settlement: "completed", attempts: 1 };

const advance = (h: Harness, toStatus: ReturnStatusValue, returnId = HARNESS_RETURN) =>
  new AdvanceReturn({ ...h.deps, paymentsPort: paid }).execute({
    tenantId: HARNESS_TENANT,
    returnId,
    toStatus,
  });

describe("AdvanceReturn (generic transition: closes only)", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("refuses every graph-valid NAMED edge with USE_NAMED_ACTION carrying fromStatus, toStatus and the owning action", async () => {
    for (const [edge, action] of Object.entries(NAMED_ACTION_BY_EDGE)) {
      const [from, to] = edge.split(">") as [ReturnStatusValue, ReturnStatusValue];
      const h = lifecycleHarness();
      await at(h, from);
      const result = await advance(h, to);
      expect(result.ok, edge).toBe(false);
      if (result.ok) continue;
      expect(result.error, edge).toBeInstanceOf(ReturnRefusalError);
      const refusal = result.error as ReturnRefusalError;
      expect(refusal.refusalCode, edge).toBe("USE_NAMED_ACTION");
      expect(refusal.httpStatus).toBe(409);
      expect(refusal.details, edge).toEqual({ fromStatus: from, toStatus: to, action });
      expect((await h.load()).status.value, edge).toBe(from);
    }
  });

  it("still closes from each closable status (rejected, items_rejected, replacement/repair requested, a paid refund)", async () => {
    for (const from of [
      "rejected",
      "items_rejected",
      "refund_requested",
      "replacement_requested",
      "repair_requested",
    ] as const) {
      const h = lifecycleHarness();
      await at(h, from);
      const result = await advance(h, "closed");
      expect(result, from).toMatchObject({ ok: true, value: { status: "closed" } });
      expect((await h.load()).status.value).toBe("closed");
    }
  });

  it("keeps the plain 409 for a graph-INVALID edge and for text that is no status at all", async () => {
    const h = lifecycleHarness();
    await at(h, "requested");
    for (const to of ["rma_generated", "inspection_completed", "closed", "nonsense"]) {
      const result = await advance(h, to as ReturnStatusValue);
      expect(result.ok, to).toBe(false);
      if (!result.ok) {
        expect(result.error, to).not.toBeInstanceOf(ReturnRefusalError);
        expect(result.error.code, to).toBe("BUSINESS_RULE");
      }
    }
    expect((await h.load()).status.value).toBe("requested");
  });

  it("answers an unknown return 404 before it looks at the edge", async () => {
    const h = lifecycleHarness();
    const result = await advance(h, "approved", "00000000-0000-4000-8000-0000000000ff");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("NOT_FOUND");
  });

  it("a refusal writes nothing: no save, no event, no notification", async () => {
    const h = lifecycleHarness();
    await at(h, "inspection_completed");
    const events = h.outboxTypes().length;
    const result = await advance(h, "items_accepted");
    expect(result.ok).toBe(false);
    const stored = await h.load();
    expect(stored.version).toBe(1);
    expect(stored.status.value).toBe("inspection_completed");
    expect(h.outboxTypes()).toHaveLength(events);
    expect(h.notified).toEqual([]);
  });

  it("cannot be used to bypass the receipt, the inspection or the accept: inspection_completed is unreachable without evidence", async () => {
    const h = lifecycleHarness();
    await at(h, "rma_generated");
    const bypass = await advance(h, "package_received");
    expect(bypass.ok).toBe(false);
    const stored = await h.load();
    expect(stored.status.value).toBe("rma_generated");
    expect(stored.receipt).toBeUndefined();
  });

  it("names accept-decision and reject-items for the two edges out of inspection_completed", async () => {
    const h = lifecycleHarness();
    await at(h, "inspection_completed");
    const accept = await advance(h, "items_accepted");
    const reject = await advance(h, "items_rejected");
    const actions = [accept, reject].map((r) =>
      r.ok ? null : (r.error as ReturnRefusalError).details?.["action"],
    );
    expect(actions).toEqual(["accept-decision", "reject-items"]);
  });

  it("names resolution for each resolution edge out of items_accepted", async () => {
    const h = lifecycleHarness();
    await at(h, "items_accepted");
    const refusals = await Promise.all(
      (["refund_requested", "replacement_requested", "repair_requested"] as const).map((to) =>
        advance(h, to),
      ),
    );
    expect(
      refusals.map((r) => (r.ok ? null : (r.error as ReturnRefusalError).details?.["action"])),
    ).toEqual(["resolution", "resolution", "resolution"]);
    expect((await h.load()).status.value).toBe("items_accepted");
  });

  it("closing announces the new status best-effort exactly like before", async () => {
    const h = lifecycleHarness();
    await at(h, "rejected");
    h.notified.length = 0;
    await advance(h, "closed");
    expect(h.notified).toEqual(["closed"]);
  });
});

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { HealthRegistry } from "@platform/health";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRuntimeCore, type RuntimeCore } from "./composition";
import { loadRuntimeConfig } from "./config";
import { startHealthServer } from "./health-server";
import { shipmentCommitSchemaHealthCheck } from "./inventory/shipment-commit-schema";
import { startWorker } from "./worker";

/**
 * Ruling (f): the 503 on `/readyz` is proven over REAL HTTP, not only through the registered check object. These tests
 * boot the real `startHealthServer` (no `./health-server` mock) — directly, and through the real `startWorker` — with a
 * not-ready schema probe and assert the status codes an orchestrator would see.
 *
 * The sweeps' timers and the delivery loop are replaced by inert handles: they are not what is under test and the core's
 * `prisma` points at nothing.
 */
vi.mock("./delivery-retry-runtime", () => ({ startDeliveryRetrySweep: () => ({ stop: vi.fn() }) }));
vi.mock("./lead-tracking-sweep-runtime", () => ({
  startLeadTrackingSweep: () => ({ stop: vi.fn() }),
}));
vi.mock("./tracking-retention-runtime", () => ({
  startTrackingRetention: () => ({ stop: vi.fn() }),
}));
vi.mock("./outbox-delivery-runtime", () => ({
  startOutboxDelivery: () => {
    throw new Error("delivery must not start with the schema not ready");
  },
}));

const servers: Server[] = [];

beforeEach(() => {
  expect.hasAssertions();
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function waitListening(port: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(response.status).toBe(200);
    },
    { timeout: 5_000, interval: 25 },
  );
}

const NOT_READY = {
  ready: false,
  missing: ["index:unique", "check:kind"],
} as const;

describe("/readyz over real HTTP", () => {
  it("answers 503 when the shipment-commit schema is not ready, and 200 on liveness", async () => {
    const registry = new HealthRegistry().register(shipmentCommitSchemaHealthCheck(NOT_READY));
    const port = await freePort();
    servers.push(startHealthServer(registry, port));
    await waitListening(port);

    const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
    const live = await fetch(`http://127.0.0.1:${port}/healthz`);

    expect(ready.status).toBe(503);
    const body = (await ready.json()) as {
      status: string;
      components: { name: string; status: string; error?: string }[];
    };
    expect(body.status).toBe("unhealthy");
    expect(body.components).toEqual([
      expect.objectContaining({ name: "inventory-shipment-commit-schema", status: "unhealthy" }),
    ]);
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ status: "ok" });
  });

  it("answers 200 on /readyz when nothing is unhealthy (the same server, the same wiring)", async () => {
    const registry = new HealthRegistry().register({
      name: "outbox-delivery",
      probe: () => Promise.resolve(),
    });
    const port = await freePort();
    servers.push(startHealthServer(registry, port));
    await waitListening(port);

    const ready = await fetch(`http://127.0.0.1:${port}/readyz`);

    expect(ready.status).toBe(200);
  });

  it("the REAL worker booted with a not-ready probe serves 503 on /readyz and 200 on /healthz, and starts no delivery", async () => {
    const port = await freePort();
    const env = {
      DATABASE_URL: "postgresql://lumo:***@localhost:5432/lumo",
      REDIS_URL: "redis://localhost:6379",
      AUTH_ISSUER_URL: "https://auth.morbeh.local",
      AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
      APP_ENV: "local",
      EVENT_TRANSPORT: "postgres",
      OUTBOX_RELAY_ENABLED: "true",
      PORT: String(port),
    } as NodeJS.ProcessEnv;
    const config = loadRuntimeConfig(env);
    // Only what the WORKER registers is judged here: the core's own database/redis probes have nothing to talk to.
    const core = { ...buildRuntimeCore(config), health: new HealthRegistry() } as RuntimeCore;
    const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);
    const handlers = new Map<string, () => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers.set(event, fn);
      return process;
    }) as never);

    try {
      const supervisor = await startWorker(config, core, {
        schemaProbe: async () => NOT_READY,
      });
      await waitListening(port);

      const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
      const live = await fetch(`http://127.0.0.1:${port}/healthz`);

      expect(ready.status).toBe(503);
      expect(JSON.stringify(await ready.json())).toContain("inventory-shipment-commit-schema");
      expect(live.status).toBe(200);
      expect(error).toHaveBeenCalledWith("inventory.shipment_commit.schema_missing", {
        missing: ["index:unique", "check:kind"],
      });
      // the mocked delivery starter throws if it is ever called; reaching here means it was withheld
      expect(supervisor.status().map((s) => s.consumerGroup)).not.toContain(
        "inventory.shipment-commit",
      );
    } finally {
      handlers.get("SIGTERM")?.(); // the worker's own shutdown closes its health server
      once.mockRestore();
      error.mockRestore();
    }
  });
});

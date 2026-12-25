import type { SupervisedConsumer } from "@platform/kafka";
import type { DirectConsumer } from "@platform/messaging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRuntimeCore, type RuntimeCore } from "./composition";
import { loadRuntimeConfig } from "./config";
import { asDirectConsumers, startWorker } from "./worker";

/**
 * `EVENT_TRANSPORT=postgres` is a promise that the worker runs with NO broker. These call the real
 * `startWorker`; the Kafka client it is given fails on anything that would open a connection, so a
 * worker that still reached for the broker fails here instead of hanging on a deploy.
 *
 * The delivery loop itself is replaced by a recorder — it would otherwise poll a database, and its
 * behaviour is covered in `outbox-delivery-runtime.test.ts`. What is pinned here is the wiring:
 * which consumers it is handed, and which health check the worker exposes.
 */
/** Order in which the worker's shutdown stopped things (health server first, delivery after every sweep). */
const shutdownTrace: string[] = [];
vi.mock("./health-server", () => ({
  startHealthServer: () => ({ close: vi.fn(() => void shutdownTrace.push("health-server")) }),
}));

const deliveryStarts: { consumers: readonly DirectConsumer[] }[] = [];
/** Resolves `stop()` of the mocked delivery loop; a test that wants a SLOW drain sets it, the default is instant. */
const deliveryDrain: { gate: Promise<void> | null } = { gate: null };
vi.mock("./outbox-delivery-runtime", () => ({
  startOutboxDelivery: (_core: RuntimeCore, consumers: readonly DirectConsumer[]) => {
    deliveryStarts.push({ consumers });
    return {
      stop: vi.fn(async () => {
        shutdownTrace.push("outbox-delivery:stopping");
        await deliveryDrain.gate;
        shutdownTrace.push("outbox-delivery");
      }),
      healthCheck: () => ({ name: "outbox-delivery", probe: async () => undefined }),
    };
  },
}));

const reconcilerStarts: { reconciler: { tick: unknown }; stop: ReturnType<typeof vi.fn> }[] = [];
/** Same idea for the reconciler's `stop()`. */
const reconcilerDrain: { gate: Promise<void> | null } = { gate: null };
vi.mock("./shipment-commit-reconciler-runtime", () => ({
  startShipmentCommitReconciler: (_core: RuntimeCore, reconciler: { tick: unknown }) => {
    const start = {
      reconciler,
      stop: vi.fn(async () => {
        shutdownTrace.push("reconciler:stopping");
        await reconcilerDrain.gate;
        shutdownTrace.push("reconciler");
      }),
    };
    reconcilerStarts.push(start);
    return { stop: start.stop };
  },
}));

const retrySweepStarts: { sweep: () => Promise<unknown>; stop: ReturnType<typeof vi.fn> }[] = [];
vi.mock("./delivery-retry-runtime", () => ({
  startDeliveryRetrySweep: (_core: RuntimeCore, sweep: () => Promise<unknown>) => {
    const start = { sweep, stop: vi.fn(() => void shutdownTrace.push("retry-sweep")) };
    retrySweepStarts.push(start);
    return { stop: start.stop };
  },
}));

const leadSweepStarts: { sweep: () => Promise<unknown>; stop: ReturnType<typeof vi.fn> }[] = [];
vi.mock("./lead-tracking-sweep-runtime", () => ({
  startLeadTrackingSweep: (_core: RuntimeCore, sweep: () => Promise<unknown>) => {
    const start = { sweep, stop: vi.fn(() => void shutdownTrace.push("lead-sweep")) };
    leadSweepStarts.push(start);
    return { stop: start.stop };
  },
}));

const retentionStarts: { run: () => Promise<unknown>; stop: ReturnType<typeof vi.fn> }[] = [];
vi.mock("./tracking-retention-runtime", () => ({
  startTrackingRetention: (_core: RuntimeCore, run: () => Promise<unknown>) => {
    const start = { run, stop: vi.fn(() => void shutdownTrace.push("retention")) };
    retentionStarts.push(start);
    return { stop: start.stop };
  },
}));

/** The order events the tracking business consumers turn into server Purchase / Delivered / Cancelled events. */
const TRACKING_BUSINESS_TOPICS = [
  "orders.order.created.v1",
  "orders.order.placed.v1",
  "orders.order.cancelled.v1",
  "fulfillment.order.returned.v1",
  "fulfillment.order.delivered.v1",
];

/**
 * `core.prisma` of these cores points at nothing, so the real schema probe cannot run here. The worker gets a probe that
 * answers "the migration is in place"; the not-ready branches are driven by the dedicated cases below, and the real
 * probe's SQL by `inventory/shipment-commit-schema.test.ts`.
 */
const READY_SCHEMA = { schemaProbe: async () => ({ ready: true, missing: [] }) };

const BASE_ENV = {
  DATABASE_URL: "postgresql://lumo:lumo@localhost:5432/lumo",
  REDIS_URL: "redis://localhost:6379",
  AUTH_ISSUER_URL: "https://auth.morbeh.local",
  AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
  APP_ENV: "local",
} as NodeJS.ProcessEnv;
const POSTGRES_ENV = {
  ...BASE_ENV,
  EVENT_TRANSPORT: "postgres",
  OUTBOX_RELAY_ENABLED: "true",
} as NodeJS.ProcessEnv;

/** A broker that does not exist: building a lazy producer is allowed, using anything is not. */
function coreWithoutBroker(env: NodeJS.ProcessEnv): {
  core: RuntimeCore;
  brokerCalls: string[];
  /** Names of the health checks the WORKER registered (the core's own are not re-run here). */
  workerHealthChecks: string[];
  /** The same checks as objects, so a case can run one's `probe()`. */
  healthChecks: { name: string; probe(): Promise<void> }[];
} {
  const brokerCalls: string[] = [];
  const workerHealthChecks: string[] = [];
  const healthChecks: { name: string; probe(): Promise<void> }[] = [];
  const refuse = (what: string) => async (): Promise<never> => {
    brokerCalls.push(what);
    throw new Error(`no broker: ${what}`);
  };
  const core = buildRuntimeCore(loadRuntimeConfig(env));
  return {
    brokerCalls,
    workerHealthChecks,
    healthChecks,
    core: {
      ...core,
      health: {
        register: (check: { name: string; probe(): Promise<void> }) => {
          workerHealthChecks.push(check.name);
          healthChecks.push(check);
        },
      },
      kafka: {
        consumer: () => {
          brokerCalls.push("consumer()");
          throw new Error("no broker: consumer()");
        },
        producer: () => ({
          connect: refuse("producer.connect"),
          disconnect: refuse("producer.disconnect"),
          send: refuse("producer.send"),
          on: vi.fn(),
          events: { DISCONNECT: "producer.disconnect" },
        }),
        admin: () => ({ connect: refuse("admin.connect"), disconnect: refuse("admin.disconnect") }),
      },
    } as unknown as RuntimeCore,
  };
}

afterEach(() => {
  shutdownTrace.length = 0;
  deliveryStarts.length = 0;
  reconcilerStarts.length = 0;
  deliveryDrain.gate = null;
  reconcilerDrain.gate = null;
  retrySweepStarts.length = 0;
  retentionStarts.length = 0;
  leadSweepStarts.length = 0;
});

describe("startWorker under EVENT_TRANSPORT=postgres", () => {
  it("boots without touching the broker", async () => {
    const { core, brokerCalls } = coreWithoutBroker(POSTGRES_ENV);

    const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core, READY_SCHEMA);

    expect(brokerCalls).toEqual([]);
    expect(supervisor.status().every((status) => !status.running)).toBe(true);
    await supervisor.stopAll();
    expect(brokerCalls).toEqual([]);
  });

  it("hands the delivery loop EVERY consumer it registered — none is left deaf", async () => {
    const { core } = coreWithoutBroker(POSTGRES_ENV);

    const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core, READY_SCHEMA);

    expect(deliveryStarts).toHaveLength(1);
    const handedOver = deliveryStarts[0]?.consumers.map((c) => `${c.consumerGroup}@${c.topic}`);
    const registered = supervisor.status().map((s) => `${s.consumerGroup}@${s.topic}`);
    expect(handedOver).toEqual(registered);
    // The paid-order fan-out and the usage meter are the flows this deployment exists to run.
    expect(handedOver).toEqual(
      expect.arrayContaining([
        "orders.payment-captured@payments.payment_intent.captured.v1",
        "orders.refund-completed@payments.refund.completed.v1",
        "finance.orders-paid@orders.order.paid.v1",
        "loyalty.orders-paid@orders.order.paid.v1",
        "licensing.usage-recorded-consumer@platform.usage.recorded.v1",
      ]),
    );
    await supervisor.stopAll();
  });

  it("hands the delivery loop the two inventory shipment-commit groups, two groups on the cancel topic", async () => {
    const { core } = coreWithoutBroker(POSTGRES_ENV);

    const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core, READY_SCHEMA);

    const handedOver = deliveryStarts[0]?.consumers.map((c) => `${c.consumerGroup}@${c.topic}`);
    expect(handedOver).toEqual(
      expect.arrayContaining([
        "inventory.shipment-commit@fulfillment.order.shipment_dispatched.v1",
        "inventory.cancel-cleanup@orders.order.cancelled.v1",
        // the tracking consumer on the SAME topic keeps its own group
        "tracking.business.order-cancelled@orders.order.cancelled.v1",
      ]),
    );
    const onCancelTopic = (handedOver ?? []).filter((c) =>
      c.endsWith("@orders.order.cancelled.v1"),
    );
    expect(onCancelTopic).toHaveLength(2);
    await supervisor.stopAll();
  });

  it("exposes the delivery loop's health check, not the Kafka consumers' (which would never be ready)", async () => {
    const { core, workerHealthChecks } = coreWithoutBroker(POSTGRES_ENV);

    await startWorker(loadRuntimeConfig(POSTGRES_ENV), core, READY_SCHEMA);

    expect(workerHealthChecks).toEqual(["outbox-delivery"]);
  });

  it("the default transport is unchanged: Kafka consumers start and the delivery loop does not", async () => {
    const started: string[] = [];
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async ({ topics }: { topics: string[] }) => {
        started.push(...topics);
      }),
      run: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    };
    const producer = {
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      on: vi.fn(),
      events: { DISCONNECT: "producer.disconnect" },
    };
    const core = {
      ...buildRuntimeCore(loadRuntimeConfig(BASE_ENV)),
      kafka: {
        consumer: () => consumer,
        producer: () => producer,
        admin: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      },
    } as unknown as RuntimeCore;

    const supervisor = await startWorker(loadRuntimeConfig(BASE_ENV), core, READY_SCHEMA);

    expect(deliveryStarts).toEqual([]);
    // the reconciler runs under Kafka too (it reads the database, not the broker)
    expect(reconcilerStarts).toHaveLength(1);
    expect(started).toContain("orders.order.paid.v1");
    expect(started).toContain("payments.refund.completed.v1");
    expect(started).toContain("fulfillment.order.shipment_dispatched.v1");
    expect(supervisor.status().map((s) => s.consumerGroup)).toEqual(
      expect.arrayContaining([
        "orders.refund-completed",
        "inventory.shipment-commit",
        "inventory.cancel-cleanup",
      ]),
    );
    // Tracking P2-D3: ingest is on by default, so the five order consumers subscribe too.
    expect(started).toEqual(expect.arrayContaining(TRACKING_BUSINESS_TOPICS));
    expect(supervisor.status().every((status) => status.running)).toBe(true);
    await supervisor.stopAll();
  });
});

describe("tracking delivery retry sweeper (P1-D2) under EVENT_TRANSPORT=postgres", () => {
  const TRACKING_ENV = { ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "true" } as NodeJS.ProcessEnv;

  it("starts the sweeper beside the outbox delivery loop when tracking ingest is on", async () => {
    const { core, brokerCalls } = coreWithoutBroker(TRACKING_ENV);

    const supervisor = await startWorker(loadRuntimeConfig(TRACKING_ENV), core, READY_SCHEMA);

    expect(retrySweepStarts).toHaveLength(1);
    expect(typeof retrySweepStarts[0]?.sweep).toBe("function");
    expect(deliveryStarts).toHaveLength(1);
    // the tracking consumer reaches the delivery loop too, so the sweeper's parked rows have a producer
    expect(deliveryStarts[0]?.consumers.map((c) => c.consumerGroup)).toContain("tracking.ingest");
    expect(brokerCalls).toEqual([]);
    await supervisor.stopAll();
  });

  it("hands the delivery loop the five order consumers of the tracking revenue path (P2-D3)", async () => {
    const { core, brokerCalls } = coreWithoutBroker(TRACKING_ENV);

    const supervisor = await startWorker(loadRuntimeConfig(TRACKING_ENV), core, READY_SCHEMA);

    const handedOver = deliveryStarts[0]?.consumers.map((c) => `${c.consumerGroup}@${c.topic}`);
    expect(handedOver).toEqual(
      expect.arrayContaining([
        "tracking.business.order-created@orders.order.created.v1",
        "tracking.business.order-placed@orders.order.placed.v1",
        "tracking.business.order-cancelled@orders.order.cancelled.v1",
        "tracking.business.fulfillment-returned@fulfillment.order.returned.v1",
        "tracking.business.fulfillment-delivered@fulfillment.order.delivered.v1",
      ]),
    );
    // each is a real direct consumer (asDirectConsumers refused none), and the broker is untouched
    expect(handedOver).toHaveLength(supervisor.status().length);
    expect(brokerCalls).toEqual([]);
    await supervisor.stopAll();
  });

  it("registers no order consumer when tracking ingest is off (same gate as the ingest consumer)", async () => {
    const OFF_ENV = { ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "off" } as NodeJS.ProcessEnv;
    const { core } = coreWithoutBroker(OFF_ENV);

    const supervisor = await startWorker(loadRuntimeConfig(OFF_ENV), core, READY_SCHEMA);

    const groups = deliveryStarts[0]?.consumers.map((c) => c.consumerGroup) ?? [];
    expect(groups.filter((group) => group.startsWith("tracking."))).toEqual([]);
    await supervisor.stopAll();
  });

  it("does not start (and never reads the table) when tracking ingest is off", async () => {
    const OFF_ENV = { ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "off" } as NodeJS.ProcessEnv;
    const { core } = coreWithoutBroker(OFF_ENV);

    const supervisor = await startWorker(loadRuntimeConfig(OFF_ENV), core, READY_SCHEMA);

    expect(retrySweepStarts).toEqual([]);
    await supervisor.stopAll();
  });

  it("is stopped with the worker", async () => {
    const { core } = coreWithoutBroker(TRACKING_ENV);
    const handlers = new Map<string, () => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers.set(event, fn);
      return process;
    }) as never);
    try {
      const supervisor = await startWorker(loadRuntimeConfig(TRACKING_ENV), core, READY_SCHEMA);
      handlers.get("SIGTERM")?.();
      await vi.waitFor(() => expect(retrySweepStarts[0]?.stop).toHaveBeenCalledTimes(1));
      await supervisor.stopAll();
    } finally {
      once.mockRestore();
    }
  });

  it("starts the privacy retention pass with the worker when tracking ingest is on, and stops it with it", async () => {
    const { core } = coreWithoutBroker(TRACKING_ENV);
    const handlers = new Map<string, () => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers.set(event, fn);
      return process;
    }) as never);
    try {
      const supervisor = await startWorker(loadRuntimeConfig(TRACKING_ENV), core, READY_SCHEMA);
      expect(retentionStarts).toHaveLength(1);
      expect(typeof retentionStarts[0]?.run).toBe("function");
      handlers.get("SIGTERM")?.();
      await vi.waitFor(() => expect(retentionStarts[0]?.stop).toHaveBeenCalledTimes(1));
      await supervisor.stopAll();
    } finally {
      once.mockRestore();
    }
  });

  it("still schedules the privacy retention when tracking ingest is off, but no ingest, delivery or sweeps (A3)", async () => {
    const OFF_ENV = { ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "off" } as NodeJS.ProcessEnv;
    const { core, brokerCalls } = coreWithoutBroker(OFF_ENV);
    const handlers = new Map<string, () => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers.set(event, fn);
      return process;
    }) as never);
    try {
      const supervisor = await startWorker(loadRuntimeConfig(OFF_ENV), core, READY_SCHEMA);

      // data written while ingest was on keeps ageing out: the retention timer is started ...
      expect(retentionStarts).toHaveLength(1);
      expect(typeof retentionStarts[0]?.run).toBe("function");
      // ... and nothing else of tracking is: no ingest or business consumer reaches the delivery loop,
      // no retry sweep, no lead sweep, and the broker is untouched
      const groups = deliveryStarts[0]?.consumers.map((c) => c.consumerGroup) ?? [];
      expect(groups.filter((group) => group.startsWith("tracking."))).toEqual([]);
      expect(retrySweepStarts).toEqual([]);
      expect(leadSweepStarts).toEqual([]);
      expect(brokerCalls).toEqual([]);

      // it is stopped with the worker
      handlers.get("SIGTERM")?.();
      await vi.waitFor(() => expect(retentionStarts[0]?.stop).toHaveBeenCalledTimes(1));
      await supervisor.stopAll();
    } finally {
      once.mockRestore();
    }
  });

  it("starts the lead tracking sweeper with the worker when tracking ingest is on, and stops it with it (P2-D9)", async () => {
    const { core, brokerCalls } = coreWithoutBroker(TRACKING_ENV);
    const handlers = new Map<string, () => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers.set(event, fn);
      return process;
    }) as never);
    try {
      const supervisor = await startWorker(loadRuntimeConfig(TRACKING_ENV), core, READY_SCHEMA);
      expect(leadSweepStarts).toHaveLength(1);
      expect(typeof leadSweepStarts[0]?.sweep).toBe("function");
      expect(brokerCalls).toEqual([]);
      handlers.get("SIGTERM")?.();
      await vi.waitFor(() => expect(leadSweepStarts[0]?.stop).toHaveBeenCalledTimes(1));
      await supervisor.stopAll();
    } finally {
      once.mockRestore();
    }
  });

  it("does not start the lead sweeper (and never reads the leads table) when tracking ingest is off", async () => {
    const OFF_ENV = { ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "off" } as NodeJS.ProcessEnv;
    const { core } = coreWithoutBroker(OFF_ENV);
    const supervisor = await startWorker(loadRuntimeConfig(OFF_ENV), core, READY_SCHEMA);
    expect(leadSweepStarts).toEqual([]);
    await supervisor.stopAll();
  });

  it("config: tracking ingest is ON by default (P2-D2, zero setup) and `off` / `false` turn it off", () => {
    expect(loadRuntimeConfig(BASE_ENV).TRACKING_INGEST_ENABLED).toBe(true);
    for (const value of ["off", "false", "OFF"]) {
      expect(
        loadRuntimeConfig({ ...BASE_ENV, TRACKING_INGEST_ENABLED: value }).TRACKING_INGEST_ENABLED,
      ).toBe(false);
    }
    for (const value of ["on", "true", "ON"]) {
      expect(
        loadRuntimeConfig({ ...BASE_ENV, TRACKING_INGEST_ENABLED: value }).TRACKING_INGEST_ENABLED,
      ).toBe(true);
    }
  });

  it("config: the sweep interval defaults to a minute and a busy-loop value falls back to it", () => {
    expect(loadRuntimeConfig(BASE_ENV).TRACKING_RETRY_SWEEP_INTERVAL_MS).toBe(60_000);
    expect(
      loadRuntimeConfig({ ...BASE_ENV, TRACKING_RETRY_SWEEP_INTERVAL_MS: "10" })
        .TRACKING_RETRY_SWEEP_INTERVAL_MS,
    ).toBe(60_000);
  });
});

/** A core whose `core.prisma.$queryRaw` answers the real schema probe with `answer` (no database behind it). */
function coreWithProbeAnswer(
  env: NodeJS.ProcessEnv,
  answer: () => Promise<readonly { item: string }[]>,
): ReturnType<typeof coreWithoutBroker> {
  const built = coreWithoutBroker(env);
  return {
    ...built,
    core: {
      ...built.core,
      prisma: { $queryRaw: answer, $disconnect: async () => undefined },
    } as unknown as RuntimeCore,
  };
}

describe("shipment-commit schema gate (S2): probe → consumers, delivery, readiness", () => {
  const NOT_READY = {
    schemaProbe: async () => ({ ready: false, missing: ["index:unique", "check:kind"] }),
  };
  const PROBE_THROWS = {
    schemaProbe: async (): Promise<never> => {
      throw new Error("connection refused");
    },
  };
  const NEW_GROUPS = ["inventory.shipment-commit", "inventory.cancel-cleanup"];

  it.each([
    ["reports a missing schema", NOT_READY, { missing: ["index:unique", "check:kind"] }],
    ["throws", PROBE_THROWS, { missing: [], error: "connection refused" }],
  ])(
    "postgres: a probe that %s starts NO delivery loop, goes unhealthy, and keeps the process alive",
    async (_name, options, logged) => {
      const { core, brokerCalls, workerHealthChecks, healthChecks } =
        coreWithoutBroker(POSTGRES_ENV);
      const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);

      const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core, options);

      // nothing may be delivered, unrouted or dead-lettered while the consumers are absent
      expect(deliveryStarts).toEqual([]);
      // and no reconciler timer: it needs the very schema the probe says is missing
      expect(reconcilerStarts).toEqual([]);
      expect(workerHealthChecks).toEqual(["inventory-shipment-commit-schema"]);
      await expect(healthChecks[0]?.probe()).rejects.toThrow(/shipment-commit schema/);
      expect(error).toHaveBeenCalledWith("inventory.shipment_commit.schema_missing", logged);
      expect(error).toHaveBeenCalledWith(
        "inventory.shipment_commit.delivery_withheld",
        expect.anything(),
      );
      // alive: the rest of the worker still came up (sweeps, unrelated consumers registered), broker untouched
      const groups = supervisor.status().map((s) => s.consumerGroup);
      expect(groups).toContain("orders.refund-completed");
      for (const group of NEW_GROUPS) expect(groups).not.toContain(group);
      expect(retentionStarts).toHaveLength(1);
      expect(brokerCalls).toEqual([]);
      error.mockRestore();
      await supervisor.stopAll();
    },
  );

  it("postgres: a ready probe registers both groups, starts delivery once, and stays healthy", async () => {
    const { core, workerHealthChecks } = coreWithoutBroker(POSTGRES_ENV);
    const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);

    const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core, READY_SCHEMA);

    expect(error).not.toHaveBeenCalled();
    expect(deliveryStarts).toHaveLength(1);
    expect(workerHealthChecks).toEqual(["outbox-delivery"]);
    expect(supervisor.status().map((s) => s.consumerGroup)).toEqual(
      expect.arrayContaining(NEW_GROUPS),
    );
    // the reconciler is started exactly once, over a coordinator-backed tick
    expect(reconcilerStarts).toHaveLength(1);
    expect(typeof reconcilerStarts[0]?.reconciler.tick).toBe("function");
    error.mockRestore();
    await supervisor.stopAll();
  });

  describe("startup registration log — the runbook's worker-group evidence", () => {
    const SHIPMENT = {
      consumerGroup: "inventory.shipment-commit",
      topic: "fulfillment.order.shipment_dispatched.v1",
    };
    const CANCEL = {
      consumerGroup: "inventory.cancel-cleanup",
      topic: "orders.order.cancelled.v1",
    };

    const registrationLogs = (info: { mock: { calls: unknown[][] } }): unknown[][] =>
      info.mock.calls.filter((call) => call[0] === "worker.consumers_registered");

    it("postgres + ready schema: ONE log names both inventory consumerGroup+topic pairs, and it is the very list handed to delivery", async () => {
      const { core, brokerCalls } = coreWithoutBroker(POSTGRES_ENV);
      const info = vi.spyOn(core.logger, "info").mockImplementation(() => undefined);

      const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core, READY_SCHEMA);

      const logs = registrationLogs(info);
      expect(logs).toHaveLength(1);
      const fields = logs[0]?.[1] as {
        transport: string;
        delivery: string;
        count: number;
        consumers: { consumerGroup: string; topic: string }[];
      };
      expect(fields).toMatchObject({ transport: "postgres", delivery: "direct" });
      expect(fields.consumers).toEqual(expect.arrayContaining([SHIPMENT, CANCEL]));
      // not a derived or hand-written list: exactly what `startOutboxDelivery` received, in order
      expect(fields.consumers).toEqual(
        (deliveryStarts[0]?.consumers ?? []).map((c) => ({
          consumerGroup: c.consumerGroup,
          topic: c.topic,
        })),
      );
      expect(fields.count).toBe(fields.consumers.length);
      // the Kafka-only `consumer started` lines are NOT what provides this evidence, and no broker API was touched
      expect(info.mock.calls.some((call) => call[0] === "consumer started")).toBe(false);
      expect(brokerCalls).toEqual([]);
      info.mockRestore();
      await supervisor.stopAll();
      expect(brokerCalls).toEqual([]);
    });

    it("postgres + schema not ready: the registration evidence carries NEITHER inventory pair and says delivery is withheld", async () => {
      const { core, brokerCalls } = coreWithoutBroker(POSTGRES_ENV);
      const info = vi.spyOn(core.logger, "info").mockImplementation(() => undefined);
      const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);

      const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core, {
        schemaProbe: async () => ({ ready: false, missing: ["index:unique"] }),
      });

      const logs = registrationLogs(info);
      expect(logs).toHaveLength(1);
      const fields = logs[0]?.[1] as {
        delivery: string;
        consumers: { consumerGroup: string; topic: string }[];
      };
      expect(fields.delivery).toBe("withheld");
      const groups = fields.consumers.map((c) => c.consumerGroup);
      expect(groups).toContain("orders.refund-completed"); // the rest of the worker is registered
      expect(groups).not.toContain(SHIPMENT.consumerGroup);
      expect(groups).not.toContain(CANCEL.consumerGroup);
      expect(JSON.stringify(info.mock.calls)).not.toContain("inventory.shipment-commit");
      expect(JSON.stringify(info.mock.calls)).not.toContain("inventory.cancel-cleanup");
      expect(deliveryStarts).toEqual([]);
      expect(brokerCalls).toEqual([]);
      info.mockRestore();
      error.mockRestore();
      await supervisor.stopAll();
    });
  });

  it("the DEFAULT probe is the real catalog probe: a database that cannot answer withholds delivery", async () => {
    const { core, workerHealthChecks } = coreWithProbeAnswer(POSTGRES_ENV, async () => {
      throw new Error("database down");
    });
    const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);

    const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core);

    expect(deliveryStarts).toEqual([]);
    expect(workerHealthChecks).toEqual(["inventory-shipment-commit-schema"]);
    expect(error).toHaveBeenCalledWith("inventory.shipment_commit.schema_missing", {
      missing: [],
      error: "database down",
    });
    error.mockRestore();
    await supervisor.stopAll();
  });

  it("the DEFAULT probe lets a migrated database through", async () => {
    const {
      SHIPMENT_COMMIT_SCHEMA_ITEMS,
      SUPPORTED_KIND_CHECK_DEFINITIONS,
      SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS,
    } = await import("./inventory/shipment-commit-schema");
    // the catalog answer of a migrated database: the CHECK items carry their complete deparsed definitions
    const definitions: Record<string, string | undefined> = {
      "check:kind": SUPPORTED_KIND_CHECK_DEFINITIONS[0],
      "check:order_shipment": SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS[0],
    };
    const { core, workerHealthChecks } = coreWithProbeAnswer(POSTGRES_ENV, async () =>
      SHIPMENT_COMMIT_SCHEMA_ITEMS.map((item) => ({ item, definition: definitions[item] ?? null })),
    );

    const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core);

    expect(deliveryStarts).toHaveLength(1);
    expect(workerHealthChecks).toEqual(["outbox-delivery"]);
    await supervisor.stopAll();
  });

  it.each([false, true])(
    "six-kind default postgres probe with weakened shipment CHECK=%s gates worker",
    async (weakened) => {
      const {
        SHIPMENT_COMMIT_SCHEMA_ITEMS,
        KIND_CHECK_SIX_KINDS,
        SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS,
      } = await import("./inventory/shipment-commit-schema");
      const shipment = SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS[0] ?? "";
      const definitions: Record<string, string> = {
        "check:kind": KIND_CHECK_SIX_KINDS,
        "check:order_shipment": weakened ? shipment.replace(" AND ", " OR ") : shipment,
      };
      const { core, workerHealthChecks, healthChecks } = coreWithProbeAnswer(
        POSTGRES_ENV,
        async () =>
          SHIPMENT_COMMIT_SCHEMA_ITEMS.map((item) => ({
            item,
            definition: definitions[item] ?? null,
          })),
      );
      const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core);
      const groups = supervisor.status().map((s) => s.consumerGroup);
      if (weakened) {
        expect(deliveryStarts).toHaveLength(0);
        expect(reconcilerStarts).toHaveLength(0);
        expect(workerHealthChecks).toEqual(["inventory-shipment-commit-schema"]);
        await expect(healthChecks[0]?.probe()).rejects.toThrow(/shipment-commit schema/);
        for (const group of NEW_GROUPS) expect(groups).not.toContain(group);
      } else {
        expect(deliveryStarts).toHaveLength(1);
        expect(reconcilerStarts).toHaveLength(1);
        expect(workerHealthChecks).toEqual(["outbox-delivery"]);
        expect(groups).toEqual(expect.arrayContaining(NEW_GROUPS));
      }
      await supervisor.stopAll();
    },
  );

  it("kafka: a six-kind-ready default probe registers both inventory groups and starts the reconciler", async () => {
    const {
      SHIPMENT_COMMIT_SCHEMA_ITEMS,
      KIND_CHECK_SIX_KINDS,
      SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS,
    } = await import("./inventory/shipment-commit-schema");
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      run: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    };
    const producer = {
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      on: vi.fn(),
      events: { DISCONNECT: "producer.disconnect" },
    };
    const definitions: Record<string, string | undefined> = {
      "check:kind": KIND_CHECK_SIX_KINDS,
      "check:order_shipment": SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS[0],
    };
    const core = {
      ...buildRuntimeCore(loadRuntimeConfig(BASE_ENV)),
      prisma: {
        $queryRaw: async () =>
          SHIPMENT_COMMIT_SCHEMA_ITEMS.map((item) => ({
            item,
            definition: definitions[item] ?? null,
          })),
        $disconnect: async () => undefined,
      },
      kafka: {
        consumer: () => consumer,
        producer: () => producer,
        admin: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      },
    } as unknown as RuntimeCore;
    const supervisor = await startWorker(loadRuntimeConfig(BASE_ENV), core);
    expect(supervisor.status().map((s) => s.consumerGroup)).toEqual(
      expect.arrayContaining(NEW_GROUPS),
    );
    expect(reconcilerStarts).toHaveLength(1);
    expect(deliveryStarts).toHaveLength(0);
    await supervisor.stopAll();
  });

  it("a HEALTHY shipment schema (six-kind CHECK, every other item) missing only the return_request_id column withholds delivery and the reconciler", async () => {
    const {
      SHIPMENT_COMMIT_SCHEMA_ITEMS,
      KIND_CHECK_SIX_KINDS,
      SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS,
    } = await import("./inventory/shipment-commit-schema");
    const definitions: Record<string, string | undefined> = {
      "check:kind": KIND_CHECK_SIX_KINDS,
      "check:order_shipment": SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS[0],
    };
    const { core, workerHealthChecks, healthChecks } = coreWithProbeAnswer(POSTGRES_ENV, async () =>
      SHIPMENT_COMMIT_SCHEMA_ITEMS.filter(
        (item) => item !== "column:inventory.inventory_adjustments.return_request_id",
      ).map((item) => ({ item, definition: definitions[item] ?? null })),
    );
    const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);

    const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core);

    expect(deliveryStarts).toEqual([]);
    expect(reconcilerStarts).toEqual([]);
    expect(workerHealthChecks).toEqual(["inventory-shipment-commit-schema"]);
    await expect(healthChecks[0]?.probe()).rejects.toThrow(/return_request_id/);
    expect(error).toHaveBeenCalledWith("inventory.shipment_commit.schema_missing", {
      missing: ["column:inventory.inventory_adjustments.return_request_id"],
    });
    for (const group of NEW_GROUPS) {
      expect(supervisor.status().map((s) => s.consumerGroup)).not.toContain(group);
    }
    error.mockRestore();
    await supervisor.stopAll();
  });

  it("a PARTIALLY applied schema (columns present, index and CHECKs missing) is also not ready", async () => {
    const { core } = coreWithProbeAnswer(POSTGRES_ENV, async () => [
      { item: "column:fulfillment.fulfillment_orders.dispatched_at" },
      { item: "column:fulfillment.fulfillment_orders.manual_carrier_name" },
      { item: "column:fulfillment.fulfillment_orders.tracking_url" },
      { item: "column:inventory.inventory_adjustments.order_ref" },
      { item: "column:inventory.inventory_adjustments.fulfillment_order_id" },
      { item: "column:inventory.inventory_adjustments.return_request_id" },
      { item: "column:inventory.inventory_adjustments.refund_request_id" },
    ]);
    const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);

    const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), core);

    expect(deliveryStarts).toEqual([]);
    expect(error).toHaveBeenCalledWith("inventory.shipment_commit.schema_missing", {
      missing: ["check:kind", "check:order_shipment", "index:unique"],
    });
    error.mockRestore();
    await supervisor.stopAll();
  });

  it("kafka: a probe that is not ready does not start the two groups; unrelated consumers still run", async () => {
    const started: string[] = [];
    const consumer = {
      connect: vi.fn(async () => undefined),
      subscribe: vi.fn(async ({ topics }: { topics: string[] }) => {
        started.push(...topics);
      }),
      run: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    };
    const producer = {
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      on: vi.fn(),
      events: { DISCONNECT: "producer.disconnect" },
    };
    const checks: string[] = [];
    const core = {
      ...buildRuntimeCore(loadRuntimeConfig(BASE_ENV)),
      health: { register: (check: { name: string }) => void checks.push(check.name) },
      kafka: {
        consumer: () => consumer,
        producer: () => producer,
        admin: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      },
    } as unknown as RuntimeCore;
    const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);

    const supervisor = await startWorker(loadRuntimeConfig(BASE_ENV), core, NOT_READY);

    expect(started).not.toContain("fulfillment.order.shipment_dispatched.v1");
    expect(started).toContain("orders.order.paid.v1");
    // the cancel topic is still consumed — by the tracking group, not the inventory one
    expect(started).toContain("orders.order.cancelled.v1");
    const groups = supervisor.status().map((s) => s.consumerGroup);
    for (const group of NEW_GROUPS) expect(groups).not.toContain(group);
    expect(groups).toContain("orders.refund-completed");
    expect(checks).toContain("inventory-shipment-commit-schema");
    expect(error).toHaveBeenCalledWith("inventory.shipment_commit.schema_missing", {
      missing: ["index:unique", "check:kind"],
    });
    // Kafka needs no delivery loop, so there is nothing to withhold
    expect(error).not.toHaveBeenCalledWith(
      "inventory.shipment_commit.delivery_withheld",
      expect.anything(),
    );
    expect(deliveryStarts).toEqual([]);
    expect(reconcilerStarts).toEqual([]); // not started under Kafka either
    error.mockRestore();
    await supervisor.stopAll();
  });

  it("shutdown stops the health server, then every sweep and the reconciler, THEN the delivery loop", async () => {
    const { core } = coreWithoutBroker({ ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "true" });
    const handlers = new Map<string, () => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers.set(event, fn);
      return process;
    }) as never);
    try {
      const supervisor = await startWorker(
        loadRuntimeConfig({ ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "true" }),
        core,
        READY_SCHEMA,
      );
      handlers.get("SIGTERM")?.();
      await vi.waitFor(() => expect(shutdownTrace).toContain("outbox-delivery"));
      expect(shutdownTrace).toEqual([
        "health-server",
        "retry-sweep",
        "retention",
        "lead-sweep",
        "reconciler:stopping",
        "reconciler",
        "outbox-delivery:stopping",
        "outbox-delivery",
      ]);
      await supervisor.stopAll();
    } finally {
      once.mockRestore();
    }
  });

  it("shutdown AWAITS the reconciler before the delivery loop is stopped, and the delivery drain before prisma is closed", async () => {
    const { core } = coreWithoutBroker(POSTGRES_ENV);
    const prismaDisconnect = vi.fn(async () => void shutdownTrace.push("prisma-disconnect"));
    const guarded = {
      ...core,
      prisma: { $disconnect: prismaDisconnect },
    } as unknown as RuntimeCore;
    let releaseReconciler: () => void = () => undefined;
    let releaseDelivery: () => void = () => undefined;
    reconcilerDrain.gate = new Promise<void>((resolve) => (releaseReconciler = resolve));
    deliveryDrain.gate = new Promise<void>((resolve) => (releaseDelivery = resolve));
    const handlers = new Map<string, () => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers.set(event, fn);
      return process;
    }) as never);
    try {
      const supervisor = await startWorker(loadRuntimeConfig(POSTGRES_ENV), guarded, READY_SCHEMA);
      handlers.get("SIGTERM")?.();

      // the reconciler's in-flight attempt is still running: the delivery loop must NOT have been told to stop yet
      await vi.waitFor(() => expect(shutdownTrace).toContain("reconciler:stopping"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(shutdownTrace).not.toContain("outbox-delivery:stopping");
      expect(prismaDisconnect).not.toHaveBeenCalled();

      releaseReconciler();
      await vi.waitFor(() => expect(shutdownTrace).toContain("outbox-delivery:stopping"));
      // the delivery pass is still in flight (ruling e): the database must stay open
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(shutdownTrace).not.toContain("outbox-delivery");
      expect(prismaDisconnect).not.toHaveBeenCalled();

      releaseDelivery();
      await vi.waitFor(() => expect(prismaDisconnect).toHaveBeenCalledTimes(1));
      expect(shutdownTrace.slice(-5)).toEqual([
        "reconciler:stopping",
        "reconciler",
        "outbox-delivery:stopping",
        "outbox-delivery",
        "prisma-disconnect",
      ]);
      expect(shutdownTrace.indexOf("reconciler")).toBeLessThan(
        shutdownTrace.indexOf("outbox-delivery:stopping"),
      );
      expect(shutdownTrace.indexOf("outbox-delivery")).toBeLessThan(
        shutdownTrace.indexOf("prisma-disconnect"),
      );
      await supervisor.stopAll();
    } finally {
      once.mockRestore();
    }
  });

  it("shutdown with delivery withheld still stops everything else and does not call a delivery stop", async () => {
    const { core } = coreWithoutBroker({ ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "true" });
    const handlers = new Map<string, () => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((event: string, fn: () => void) => {
      handlers.set(event, fn);
      return process;
    }) as never);
    const error = vi.spyOn(core.logger, "error").mockImplementation(() => undefined);
    try {
      const supervisor = await startWorker(
        loadRuntimeConfig({ ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "true" }),
        core,
        NOT_READY,
      );
      handlers.get("SIGTERM")?.();
      await vi.waitFor(() => expect(shutdownTrace).toContain("lead-sweep"));
      expect(shutdownTrace).toEqual(["health-server", "retry-sweep", "retention", "lead-sweep"]);
      await supervisor.stopAll();
    } finally {
      error.mockRestore();
      once.mockRestore();
    }
  });
});

describe("asDirectConsumers", () => {
  it("refuses, by name, a consumer that has no broker-less delivery", () => {
    const kafkaOnly: SupervisedConsumer = {
      topic: "orders.order.paid.v1",
      consumerGroup: "legacy.kafka-only",
      isRunning: false,
      start: async () => undefined,
      stop: async () => undefined,
    };

    expect(() => asDirectConsumers([kafkaOnly])).toThrow(
      /consumer "legacy\.kafka-only" on "orders\.order\.paid\.v1" has no broker-less delivery/,
    );
  });
});

describe("config: EVENT_TRANSPORT", () => {
  it("defaults to kafka", () => {
    expect(loadRuntimeConfig(BASE_ENV).EVENT_TRANSPORT).toBe("kafka");
  });

  it("refuses postgres with the outbox relay off — nothing would ever be delivered", () => {
    expect(() => loadRuntimeConfig({ ...BASE_ENV, EVENT_TRANSPORT: "postgres" })).toThrow(
      /EVENT_TRANSPORT=postgres requires OUTBOX_RELAY_ENABLED=true/,
    );
  });

  it("accepts postgres with tracking ingest on — the runtime API appends events to the outbox (P1-D1)", () => {
    const config = loadRuntimeConfig({ ...POSTGRES_ENV, TRACKING_INGEST_ENABLED: "true" });
    expect(config.EVENT_TRANSPORT).toBe("postgres");
    expect(config.TRACKING_INGEST_ENABLED).toBe(true);
  });

  it("TRACKING_EDGE_SECRET is optional and a value under 32 characters is treated as unset, not a crash", () => {
    expect(loadRuntimeConfig(BASE_ENV).TRACKING_EDGE_SECRET).toBeUndefined();
    expect(
      loadRuntimeConfig({ ...BASE_ENV, TRACKING_EDGE_SECRET: "too-short" }).TRACKING_EDGE_SECRET,
    ).toBeUndefined();
    const secret = "edge-secret-".padEnd(40, "x");
    expect(
      loadRuntimeConfig({ ...BASE_ENV, TRACKING_EDGE_SECRET: secret }).TRACKING_EDGE_SECRET,
    ).toBe(secret);
  });

  it("rejects an unknown transport instead of silently falling back to kafka", () => {
    expect(() => loadRuntimeConfig({ ...BASE_ENV, EVENT_TRANSPORT: "rabbit" })).toThrow();
  });
});

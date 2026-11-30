import { describe, expect, it, vi, beforeEach } from "vitest";
import { loadRuntimeConfig } from "./config";
import { buildRuntimeCore } from "./composition";

/**
 * The API must bind dual-stack ("::"): on Linux a "::" listener also accepts IPv4, and Railway
 * private networking (runtime-api.railway.internal) resolves to IPv6 only on legacy environments.
 * A "0.0.0.0" listener silently refuses those connections. Same mock-and-inspect convention as
 * the V-1 and H-03 regression tests.
 */

const { mockListen, mockCreateAdminHttpApi } = vi.hoisted(() => {
  const listen = vi.fn(async (_options: { port: number; host: string }) => undefined);
  return {
    mockListen: listen,
    mockCreateAdminHttpApi: vi.fn(async () => ({
      listen,
      close: vi.fn(async () => undefined),
    })),
  };
});

vi.mock("@platform/admin", () => ({
  createAdminHttpApi: mockCreateAdminHttpApi,
  LoggingEmailSender: class {
    send() {
      return Promise.resolve();
    }
  },
  ResendEmailSender: class {
    send() {
      return Promise.resolve();
    }
  },
  ResendStoreEmailProvider: class {
    send() {
      return Promise.resolve({ ok: true });
    }
  },
}));

const validEnv = {
  APP_ENV: "local",
  DATABASE_URL: "postgresql://lumo:***@localhost:5432/lumo",
  REDIS_URL: "redis://localhost:6379",
  KAFKA_BROKERS: "localhost:19092",
  AUTH_ISSUER_URL: "https://auth.morbeh.local",
  AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
  KETO_WRITE_URL: "https://keto.morbeh.local:4467",
  KRATOS_PUBLIC_URL: "https://kratos.morbeh.local:4433",
  KRATOS_ADMIN_URL: "https://kratos.morbeh.local:4434",
} as NodeJS.ProcessEnv;

describe("startApi() listen host", () => {
  beforeEach(() => {
    mockListen.mockClear();
  });

  it('listens on the dual-stack host "::" with the configured port', async () => {
    expect.hasAssertions();
    const { startApi } = await import("./api");
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    const config = loadRuntimeConfig(validEnv);

    await startApi(config, core);

    expect(mockListen).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledWith({ port: config.PORT, host: "::" });
  });
});

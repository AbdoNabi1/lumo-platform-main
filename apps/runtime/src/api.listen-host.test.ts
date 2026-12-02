import { describe, expect, it, vi, beforeEach } from "vitest";
import { loadRuntimeConfig } from "./config";
import { buildRuntimeCore } from "./composition";

/**
 * The API binds API_LISTEN_HOST: "0.0.0.0" by default so it boots on a host without IPv6, "::" where
 * Railway private networking needs dual-stack. An invalid value is the default (never a crash), and a
 * listen failure such as EADDRINUSE still surfaces. Same mock-and-inspect convention as the V-1 and
 * H-03 regression tests.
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

async function start(extra: NodeJS.ProcessEnv = {}): Promise<number> {
  const { startApi } = await import("./api");
  const env = { ...validEnv, ...extra };
  const core = buildRuntimeCore(loadRuntimeConfig(env));
  const config = loadRuntimeConfig(env);
  await startApi(config, core);
  return config.PORT;
}

describe("startApi() listen host", () => {
  beforeEach(() => {
    mockListen.mockReset();
    mockListen.mockImplementation(async () => undefined);
  });

  it('listens on "0.0.0.0" with the configured port when API_LISTEN_HOST is unset', async () => {
    expect.hasAssertions();
    const port = await start();

    expect(mockListen).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledWith({ port, host: "0.0.0.0" });
  });

  it('listens on the dual-stack "::" when API_LISTEN_HOST=::', async () => {
    expect.hasAssertions();
    const port = await start({ API_LISTEN_HOST: "::" });

    expect(mockListen).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledWith({ port, host: "::" });
  });

  it("an invalid API_LISTEN_HOST boots on the default 0.0.0.0 instead of crashing", async () => {
    expect.hasAssertions();
    const port = await start({ API_LISTEN_HOST: "not a host" });

    expect(mockListen).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledWith({ port, host: "0.0.0.0" });
  });

  it("does not swallow EADDRINUSE: startApi rejects and never retries another host", async () => {
    expect.hasAssertions();
    mockListen.mockRejectedValue(
      Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" }),
    );

    await expect(start({ API_LISTEN_HOST: "::" })).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(mockListen).toHaveBeenCalledTimes(1);
  });
});

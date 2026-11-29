import { connectionsForDelivery, wireAdPlatforms } from "@platform/ad-platforms";
import {
  CredentialLookupUnavailableError,
  HttpJsonAdapter,
  type DeliveryRequest,
} from "@platform/tracking";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConnectionCredentialResolver } from "./connection-credential-resolver";

beforeEach(() => {
  expect.hasAssertions();
});

const SECRET = "EAAB1234567890abcdRESOLVERTOKEN";

function realConnections() {
  // The in-memory branch of the real ad platforms context (stub vault, allowed here): the same use cases the
  // runtime composes over Prisma, so what the resolver opens is what a saved connection really stores.
  const wired = wireAdPlatforms({
    clock: { now: () => new Date("2026-11-24T10:00:00.000Z") },
    idGenerator: { generate: () => "01930000-0000-7000-8000-000000000001" },
  });
  return { wired, connections: connectionsForDelivery(wired.internal) };
}

async function save(
  wired: ReturnType<typeof realConnections>["wired"],
  tenantId: string,
  enabled: boolean,
  expectedVersion: number,
) {
  const response = await wired.controller.save({
    tenantId,
    platform: "meta",
    enabled,
    publicConfig: { platform: "meta", pixelId: "123456789012345" },
    secret: SECRET,
    expectedVersion,
  });
  expect(response.status).toBe(200);
}

const fallback = () => ({
  resolve: vi.fn((_ref: string) => Promise.resolve("from-vault" as string | null)),
});

describe("ConnectionCredentialResolver", () => {
  it("opens conn://<tenant>/<platform> from the sealed connection", async () => {
    const { wired, connections } = realConnections();
    await save(wired, "t-1", true, 0);
    const base = fallback();
    const resolver = new ConnectionCredentialResolver({ connections, fallback: base });

    await expect(resolver.resolve("conn://t-1/meta")).resolves.toBe(SECRET);
    expect(base.resolve).not.toHaveBeenCalled();
  });

  it("returns null for a disabled connection, a missing one and another tenant's", async () => {
    const { wired, connections } = realConnections();
    await save(wired, "t-1", true, 0);
    const resolver = new ConnectionCredentialResolver({ connections, fallback: fallback() });

    await expect(resolver.resolve("conn://t-2/meta")).resolves.toBeNull();
    await expect(resolver.resolve("conn://t-1/tiktok")).resolves.toBeNull();

    await save(wired, "t-1", false, 1);
    await expect(resolver.resolve("conn://t-1/meta")).resolves.toBeNull();
  });

  it("delegates every other reference to the existing resolver", async () => {
    const base = fallback();
    const openSecret = vi.fn();
    const resolver = new ConnectionCredentialResolver({
      connections: { openSecret },
      fallback: base,
    });

    await expect(resolver.resolve("vault://tracking/meta/access_token")).resolves.toBe(
      "from-vault",
    );
    expect(base.resolve).toHaveBeenCalledWith("vault://tracking/meta/access_token");
    expect(openSecret).not.toHaveBeenCalled();
  });

  it.each([
    "conn://t-1/google_ads",
    "conn://t-1/meta/extra",
    "conn:///meta",
    "conn://t-1/",
    "xconn://t-1/meta",
  ])("does not treat %s as a connection reference", async (ref) => {
    const base = fallback();
    const openSecret = vi.fn();
    const resolver = new ConnectionCredentialResolver({
      connections: { openSecret },
      fallback: base,
    });

    await resolver.resolve(ref);

    expect(openSecret).not.toHaveBeenCalled();
    expect(base.resolve).toHaveBeenCalledWith(ref);
  });

  it("a connection read that THROWS is a typed, message-less 'unavailable' — not an absent credential (B2)", async () => {
    const resolver = new ConnectionCredentialResolver({
      connections: { openSecret: () => Promise.reject(new Error(`vault says ${SECRET}`)) },
      fallback: fallback(),
    });

    const failure = await resolver.resolve("conn://t-1/meta").then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(CredentialLookupUnavailableError);
    // nothing the vault said survives: not the message, not a cause
    expect(
      JSON.stringify([String(failure), (failure as Error).message, (failure as Error).cause]),
    ).not.toContain(SECRET);
    expect((failure as Error).cause).toBeUndefined();
  });

  it("through the delivery adapter: absent is permanent, a failed lookup is retryable, and neither leaks", async () => {
    const send = vi.fn().mockResolvedValue({ status: 200 });
    const request: DeliveryRequest = {
      destination: "meta.capi.shop",
      endpoint: {
        url: "https://graph.facebook.com/v27.0/1/events",
        method: "POST",
        credentialRef: "conn://t-1/meta",
        auth: { kind: "query", param: "access_token" },
        timeoutMs: 5_000,
      },
      payload: { data: [] },
      dedupId: "lead_1",
      eventId: "e-1",
      platform: "meta",
    };
    const adapterFor = (openSecret: () => Promise<string | null>) =>
      new HttpJsonAdapter({
        http: { send },
        credentials: new ConnectionCredentialResolver({
          connections: { openSecret },
          fallback: fallback(),
        }),
      });

    const absent = await adapterFor(() => Promise.resolve(null)).send(request);
    expect(absent).toMatchObject({ ok: false, retryable: false });
    expect(absent.error).toBe("credential conn://t-1/meta unresolved");

    const unreadable = await adapterFor(() =>
      Promise.reject(new Error(`ETIMEDOUT postgres://u:${SECRET}@db`)),
    ).send(request);
    expect(unreadable).toMatchObject({
      ok: false,
      retryable: true,
      error: "credential lookup unavailable",
    });
    expect(JSON.stringify(unreadable)).not.toContain(SECRET);

    // the lookup that failed once then succeeds: the next send goes out
    let calls = 0;
    const flaky = adapterFor(() =>
      (calls += 1) === 1 ? Promise.reject(new Error("blip")) : Promise.resolve(SECRET),
    );
    expect(await flaky.send(request)).toMatchObject({ ok: false, retryable: true });
    expect(await flaky.send(request)).toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledTimes(1); // nothing went out until the secret was in hand
  });

  it("treats an empty secret as unresolved", async () => {
    const resolver = new ConnectionCredentialResolver({
      connections: { openSecret: () => Promise.resolve("") },
      fallback: fallback(),
    });
    await expect(resolver.resolve("conn://t-1/meta")).resolves.toBeNull();
  });
});

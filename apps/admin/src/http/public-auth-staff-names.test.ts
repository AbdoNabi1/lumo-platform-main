import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NativeTokenIssuer } from "@platform/auth";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  HashedPasswordAuthProvider,
  InMemoryPasswordCredentialStore,
  ScryptPasswordHasher,
} from "@platform/security";
import { wireAdmin, type WiredAdmin } from "../composition";
import type { CustomerCredentialsPort } from "../interfaces/customer-credentials.port";
import type { SignupEmailPort } from "../interfaces/signup-email.port";
import { bootstrapStaffOwner } from "../staff-owner-bootstrap";
import { publicAuthRoutes } from "./public-auth-routes";
import { publicStaffAuthRoutes } from "./public-staff-auth-routes";

/**
 * Staff logins and shoppers' logins share one credential table; staff ones are stored under
 * `staff:<email>`. No shopper route may read, lock or replace one. Real composition, real routes, the
 * real hashed password provider over an in-memory store.
 */

const TENANT = "tenant-local";
const STAFF_EMAIL = "owner@example.test";
const STAFF_NAME = `staff:${STAFF_EMAIL}`;
const STAFF_PASSWORD = "staff-password-1";
const SHOPPER_PASSWORD = "shopper-password-1";
const clock: Clock = { now: () => new Date("2026-12-26T10:00:00.000Z") };

/** Spellings the password provider resolves to the SAME stored identifier. */
const STAFF_SPELLINGS = [
  STAFF_NAME,
  " STAFF:Owner@Example.Test ",
  "  StAfF:OWNER@example.TEST\t",
  "\nsTaFf:owner@EXAMPLE.test",
];

interface Response {
  readonly status: number;
  readonly body: unknown;
}

async function harness() {
  let n = 0;
  const idGenerator: IdGenerator = {
    generate: () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}`,
  };
  const store = new InMemoryPasswordCredentialStore();
  const mail: string[] = [];
  const signupEmail: SignupEmailPort = {
    isAvailable: vi.fn(() => Promise.resolve(true)),
    sendCompleteAccountEmail: (input) => Promise.resolve(void mail.push(input.email)),
    sendAlreadyRegisteredEmail: (input) => Promise.resolve(void mail.push(input.email)),
  };
  const admin: WiredAdmin = wireAdmin({
    serializer: new InMemoryEventSerializer(),
    idGenerator,
    clock,
    signupEmail,
    passwordAuthProvider: new HashedPasswordAuthProvider({
      store,
      hasher: new ScryptPasswordHasher({ log2N: 10 }),
      clock,
    }),
    staffTokenIssuer: new NativeTokenIssuer({
      privateKey: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey,
      issuer: "https://api.test/",
      audience: "morbeh-admin",
      ttlSeconds: 7200,
    }),
  });
  const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;
  await bootstrapStaffOwner(admin, {
    tenantId: TENANT,
    email: STAFF_EMAIL,
    password: STAFF_PASSWORD,
    logger: silent,
  });
  const seeded = await store.find(TENANT, STAFF_NAME);
  if (seeded === null) throw new Error("the staff login was not seeded");
  return { admin, store, mail, signupEmail, seeded };
}

type Harness = Awaited<ReturnType<typeof harness>>;

let h: Harness;
beforeEach(async () => {
  h = await harness();
});

function post(path: string, body: unknown): Promise<Response> {
  const route = [...publicAuthRoutes(h.admin), ...publicStaffAuthRoutes(h.admin)].find(
    (r) => r.method === "POST" && r.path === path,
  );
  if (route === undefined) throw new Error(`no route POST ${path}`);
  return route.handle({
    body,
    params: {},
    query: {},
    context: { tenantId: TENANT, requestId: "req-1", headers: {} },
  } as never) as Promise<Response>;
}

const register = (email: string, password = SHOPPER_PASSWORD) =>
  post("/public/auth/register", { email, name: "Sam Shopper", password });
const login = (email: string, password = SHOPPER_PASSWORD) =>
  post("/public/auth/login", { email, password });
const completeSignup = (token: string) =>
  post("/public/auth/signup/complete", { token, name: "Real Name", password: SHOPPER_PASSWORD });
const staffLogin = () =>
  post("/public/auth/staff/login", { email: STAFF_EMAIL, password: STAFF_PASSWORD });

/** The staff member signs in with the old password, and their credential is the seeded one. */
async function expectStaffUntouched(): Promise<void> {
  expect(await h.store.find(TENANT, STAFF_NAME)).toEqual(h.seeded);
  const signedIn = await staffLogin();
  expect(signedIn.status).toBe(200);
  expect((signedIn.body as { accessToken?: string }).accessToken).toBeTruthy();
}

async function guestCheckout(email: string): Promise<string> {
  const resolved = await h.admin.publicReads.customers.resolveGuestCustomer({
    email,
    name: "Guest Buyer",
    tenantId: TENANT,
  });
  expect(resolved.status).toBe(200);
  return (resolved.body as { customerId: string }).customerId;
}

/** A sign-up link issued past the public routes, as one mailed before this rule existed would be. */
async function signupToken(email: string): Promise<{ token: string; customerId: string }> {
  const customerId = await guestCheckout(email);
  const requested = await h.admin.publicReads.customers.requestSignupLink({
    email,
    tenantId: TENANT,
  });
  return { token: (requested.body as { token: string }).token, customerId };
}

async function principalOf(customerId: string): Promise<unknown> {
  const resolved = await h.admin.securityWiring.security.resolvePrincipal({
    tenantId: TENANT,
    subjectRef: customerId,
  });
  return (resolved.body as { principal: unknown }).principal;
}

/** The 422 any invalid email gets on the same route. */
async function invalidEmailAnswer(): Promise<Response> {
  const answer = await register("not-an-email");
  expect(answer.status).toBe(422);
  return answer;
}

describe("POST /public/auth/register with a staff sign-in name", () => {
  it.each(STAFF_SPELLINGS)(
    "refuses %j like an invalid email, staff login intact",
    async (email) => {
      const expected = await invalidEmailAnswer();

      const response = await register(email);

      expect(response).toEqual(expected);
      await expectStaffUntouched();
    },
  );

  it("looks nothing up, stores nothing and mails nothing", async () => {
    const requestLink = vi.spyOn(h.admin.publicReads.customers, "requestSignupLink");
    const registerCustomer = vi.spyOn(h.admin.publicReads.customers, "register");

    expect((await register(STAFF_NAME)).status).toBe(422);

    expect(h.signupEmail.isAvailable).not.toHaveBeenCalled();
    expect(requestLink).not.toHaveBeenCalled();
    expect(registerCustomer).not.toHaveBeenCalled();
    expect(h.mail).toEqual([]);
  });

  it("mails no sign-up link for a guest customer stored under such an email", async () => {
    await guestCheckout(STAFF_NAME);

    expect((await register(STAFF_NAME)).status).toBe(422);

    expect(h.mail).toEqual([]);
  });

  it("is refused by the controller's own register too, before a customer is stored", async () => {
    const expected = await invalidEmailAnswer();
    const registerCustomer = vi.spyOn(h.admin.publicReads.customers, "register");

    for (const email of STAFF_SPELLINGS) {
      expect(
        await h.admin.customerAuth.register({
          email,
          name: "Sam Shopper",
          password: SHOPPER_PASSWORD,
          tenantId: TENANT,
        }),
      ).toEqual(expected);
    }

    expect(registerCustomer).not.toHaveBeenCalled();
    await expectStaffUntouched();
  });
});

describe("POST /public/auth/signup/complete for a staff sign-in name", () => {
  it.each([STAFF_NAME, " STAFF:Owner@Example.Test ", "staff:nobody@example.test"])(
    "writes no principal and no credential for %j",
    async (email) => {
      const expected = await invalidEmailAnswer();
      const { token, customerId } = await signupToken(email);

      const response = await completeSignup(token);

      expect(response).toEqual(expected);
      expect(await principalOf(customerId)).toBeNull();
      expect(await h.store.find(TENANT, "staff:nobody@example.test")).toBeNull();
      await expectStaffUntouched();
      // Identity had already used the link up: it cannot be tried again.
      expect((await completeSignup(token)).status).toBe(404);
    },
  );
});

describe("POST /public/auth/login with a staff sign-in name", () => {
  it("eleven wrong tries count nothing and lock nothing", async () => {
    const authenticate = vi.spyOn(h.admin.securityWiring.security, "authenticate");
    const wrong = await login("nobody@example.test", "wrong-password");
    authenticate.mockClear();

    for (let i = 0; i < 11; i += 1) {
      const spelling = STAFF_SPELLINGS[i % STAFF_SPELLINGS.length] ?? STAFF_NAME;
      expect(await login(spelling, "wrong-password")).toEqual(wrong);
    }

    expect(authenticate).not.toHaveBeenCalled();
    await expectStaffUntouched();
  });

  it.each(STAFF_SPELLINGS)(
    "the right staff password as %j gives 401, no session",
    async (email) => {
      const wrong = await login("nobody@example.test", "wrong-password");
      const authenticate = vi.spyOn(h.admin.securityWiring.security, "authenticate");

      const response = await login(email, STAFF_PASSWORD);

      expect(response.status).toBe(401);
      expect(response).toEqual(wrong);
      expect(authenticate).not.toHaveBeenCalled();
    },
  );
});

describe("ordinary shoppers and staff are unaffected", () => {
  it.each(["shopper@example.test", "staff@shop.com", "staffx:y@shop.com"])(
    "%s signs up and signs in",
    async (email) => {
      expect((await register(email)).status).toBe(201);
      expect((await login(email)).status).toBe(200);
      await expectStaffUntouched();
    },
  );

  it.each(["guest@example.test", "staff@shop.com", "staffx:y@shop.com"])(
    "%s upgrades from guest and signs in",
    async (email) => {
      const { token } = await signupToken(email);

      expect((await completeSignup(token)).status).toBe(201);
      expect((await login(email)).status).toBe(200);
      await expectStaffUntouched();
    },
  );
});

describe("the shopper credential adapter", () => {
  /** The composed port itself: the second line of defence, for any future caller. */
  const adapter = (): CustomerCredentialsPort =>
    (h.admin.customerAuth as unknown as { deps: { credentials: CustomerCredentialsPort } }).deps
      .credentials;

  it.each(STAFF_SPELLINGS)("throws for %j and writes nothing", async (identifier) => {
    await expect(
      adapter().setPassword(identifier, SHOPPER_PASSWORD, "shopper-1", TENANT),
    ).rejects.toThrow("staff sign-in name");
    await expectStaffUntouched();
  });

  it("still stores an ordinary shopper's password", async () => {
    await adapter().setPassword("staff@shop.com", SHOPPER_PASSWORD, "shopper-1", TENANT);
    expect((await h.store.find(TENANT, "staff@shop.com"))?.principalExternalId).toBe("shopper-1");
  });
});

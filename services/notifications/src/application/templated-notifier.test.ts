import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireNotifications } from "../composition";
import type { Notification } from "../domain/notification";
import type { StoreEmailMessage } from "./email-connection-ports";
import { InMemoryStoreEmailProvider } from "../infrastructure/in-memory-store-email-provider";
import { STORE_KEY } from "../testing/store-email-fixture";
import { testEmailVault } from "../testing/email-connection-doubles";
import { staffRecipientRef } from "./staff-recipient-ref";

const TENANT = "tenant-a";
const clock: Clock = { now: () => new Date("2026-11-26T10:00:00.000Z") };

function ids(): IdGenerator {
  let counter = 0;
  return { generate: () => `id-${(counter += 1)}` };
}

interface Options {
  /** false: the store never connected an email account. */
  readonly connected?: boolean;
  /** true: connected, then switched off. */
  readonly disabled?: boolean;
  readonly language?: string | null;
  readonly storeLocale?: string | null;
  readonly customers?: Record<string, { name: string; email: string; language: string | null }>;
}

/**
 * Wires the real notifications context with a store's email account connected through the real
 * `SaveEmailConnection` use case (real envelope sealing, recording provider twin).
 */
async function setup(options: Options = {}) {
  const provider = new InMemoryStoreEmailProvider();
  const sent: StoreEmailMessage[] = [];
  const originalSend = provider.send.bind(provider);
  provider.send = (credentials, message) => {
    sent.push(message);
    return originalSend(credentials, message);
  };
  const logs: { message: string; fields?: unknown }[] = [];
  const customers = options.customers ?? {
    "cust-1": { name: "Sara", email: "sara@customer.test", language: options.language ?? null },
  };
  const app = wireNotifications(
    { serializer: new InMemoryEventSerializer(), idGenerator: ids(), clock },
    {
      store: {
        get: () =>
          Promise.resolve({
            storeName: "Nusuj Store",
            contactEmail: "shop@gmail.com",
            defaultLocale: options.storeLocale === undefined ? "en" : options.storeLocale,
          }),
      },
      emailVault: testEmailVault(),
      emailProvider: provider,
      recipients: { resolve: (_tenant, ref) => Promise.resolve(customers[ref] ?? null) },
      log: { warn: (message, fields) => void logs.push({ message, fields }) },
    },
  );
  if (options.connected !== false) {
    const saved = await app.emailConnection.save({
      tenantId: TENANT,
      expectedVersion: null,
      kind: "resend",
      fromEmail: "shop@nusuj.com",
      apiKey: STORE_KEY,
      actorEmail: "staff@nusuj.com",
    });
    expect(saved.status).toBe(200);
    if (options.disabled === true) {
      await app.emailConnection.setEnabled({
        tenantId: TENANT,
        expectedVersion: 1,
        enabled: false,
      });
    }
  }
  // The connection's own test mail is not a customer mail.
  provider.calls.length = 0;
  sent.length = 0;
  return { app, provider, logs, sent };
}

const ORDER_JSON = JSON.stringify({
  lines: [{ name: "<script>alert(1)</script> Shirt", quantity: 2, unitAmountMinor: 45000 }],
  subtotalMinor: 90000,
  totalMinor: 95000,
});

const orderVars = {
  order_number: "#1042",
  currency: "EGP",
  total_minor: "95000",
  order_json: ORDER_JSON,
};

function request(
  overrides: Partial<
    Parameters<Awaited<ReturnType<typeof setup>>["app"]["notifier"]["execute"]>[0]
  > = {},
) {
  return {
    tenantId: TENANT,
    template: "order_confirmation" as const,
    eventKey: "order-1",
    sourceRef: "orders:#1042",
    recipientRef: "cust-1",
    variables: orderVars,
    ...overrides,
  };
}

async function row(
  app: Awaited<ReturnType<typeof setup>>["app"],
  notificationId: string,
): Promise<Notification> {
  const response = await app.notifications.get({ tenantId: TENANT, notificationId });
  return response.body as Notification;
}

describe("TemplatedNotifier + TemplatedEmailProvider (Wave 2b)", () => {
  it("sends the confirmation once through the STORE's account: its name at its own address, escaped HTML", async () => {
    expect.hasAssertions();
    const ctx = await setup();
    const { app, sent } = ctx;
    const result = await app.notifier.execute(request());
    expect(result).toMatchObject({ ok: true, value: { status: "sent", deduplicated: false } });
    expect(sent).toHaveLength(1);
    expect(ctx.provider.calls[0]?.credentials).toEqual({ kind: "resend", apiKey: STORE_KEY });
    const mail = sent[0]!;
    expect(mail).toMatchObject({
      to: "sara@customer.test",
      from: '"Nusuj Store" <shop@nusuj.com>',
    });
    expect("replyTo" in mail).toBe(false);
    expect(mail.subject).toBe("Order #1042 confirmed");
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; Shirt");
    expect(mail.text).toContain("Hi Sara");
    expect(mail.idempotencyKey).toMatch(/:attempt:0$/);
  });

  // Wave 3b-4b (D13): only a real `true` says the tax is inside the prices; stored rows without it read as before.
  it.each([
    [true, "Taxes (included): "],
    [false, "Taxes: "],
    ["true", "Taxes: "],
    [1, "Taxes: "],
    [undefined, "Taxes: "],
  ])("stored taxIncluded %j reads as %j", async (taxIncluded, label) => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    const orderJson = JSON.stringify({
      lines: [],
      taxMinor: 100,
      totalMinor: 95000,
      ...(taxIncluded === undefined ? {} : { taxIncluded }),
    });
    await app.notifier.execute(request({ variables: { ...orderVars, order_json: orderJson } }));
    expect(sent[0]?.text).toContain(label);
  });

  it("a retried event never mails twice (idempotent)", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    await app.notifier.execute(request());
    const again = await app.notifier.execute(request());
    expect(again).toMatchObject({ ok: true, value: { status: "sent", deduplicated: true } });
    expect(sent).toHaveLength(1);
    await app.notifier.execute(request({ eventKey: "order-2" }));
    expect(sent).toHaveLength(2);
  });

  // Synchronous vault work exceeded the default deadline in base CI (7.2 s).
  it(
    "writes in the customer's language, else the store's default, and uses the merchant's override",
    { timeout: 30_000 },
    async () => {
      expect.hasAssertions();
      const arabic = await setup({ language: "ar" });
      await arabic.app.notifier.execute(request());
      expect(arabic.sent[0]!.subject).toBe("تم تأكيد طلبك #1042");
      expect(arabic.sent[0]!.html).toContain('dir="rtl"');

      const storeDefault = await setup({ language: null, storeLocale: "ar" });
      await storeDefault.app.notifier.execute(request());
      expect(storeDefault.sent[0]!.subject).toBe("تم تأكيد طلبك #1042");

      const english = await setup({ language: "fr", storeLocale: null });
      await english.app.notifier.execute(request());
      expect(english.sent[0]!.subject).toBe("Order #1042 confirmed");

      const custom = await setup();
      await custom.app.settings.putTemplate({
        tenantId: TENANT,
        key: "order_confirmation",
        locale: "en",
        subject: "Thanks {{customer_name}}!",
        body: "We got {{order_number}} ({{order_total}}).",
      });
      await custom.app.notifier.execute(request());
      expect(custom.sent[0]!.subject).toBe("Thanks Sara!");
      expect(custom.sent[0]!.text).toMatch(/^We got #1042 \(.*950\.00.*\)\.$/);
    },
  );

  it("a switched-off template sends nothing and leaves a cancelled row with reason DISABLED", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    await app.settings.updateSettings({
      tenantId: TENANT,
      expectedVersion: null,
      values: { senderEmail: null, staffRecipients: [], disabledTemplates: ["order_confirmation"] },
    });
    const result = await app.notifier.execute(request());
    expect(result).toMatchObject({ ok: true, value: { status: "cancelled", deduplicated: false } });
    expect(sent).toHaveLength(0);
    const id = result.ok ? result.value.notificationId : "";
    const notification = await row(app, id);
    const last = notification.history.at(-1);
    expect(last?.status).toBe("cancelled");
    expect(last?.reason).toBe("DISABLED");
    // a replay of the same event stays cancelled and quiet
    expect(await app.notifier.execute(request())).toMatchObject({
      ok: true,
      value: { deduplicated: true },
    });
  });

  it("no connection: the notification is recorded failed EMAIL_NOT_CONNECTED and nothing is sent", async () => {
    expect.hasAssertions();
    const { app, sent, provider } = await setup({ connected: false });
    const result = await app.notifier.execute(request());
    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(sent).toHaveLength(0);
    expect(provider.calls).toHaveLength(0);
    const notification = await row(app, result.ok ? result.value.notificationId : "");
    expect(notification.attempts.at(-1)?.providerRef).toBe("EMAIL_NOT_CONNECTED");
    expect(notification.history.at(-1)?.reason).toBe("EMAIL_NOT_CONNECTED");
  });

  it("a switched-off connection: failed EMAIL_NOT_CONNECTED, nothing sent; switching it back on mails again", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup({ disabled: true });
    const first = await app.notifier.execute(request());
    expect(first).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(sent).toHaveLength(0);
    const notification = await row(app, first.ok ? first.value.notificationId : "");
    expect(notification.history.at(-1)?.reason).toBe("EMAIL_NOT_CONNECTED");
    await app.emailConnection.setEnabled({ tenantId: TENANT, expectedVersion: 2, enabled: true });
    const second = await app.notifier.execute(request({ eventKey: "order-2" }));
    expect(second).toMatchObject({ ok: true, value: { status: "sent" } });
    expect(sent).toHaveLength(1);
  });

  it("a connection whose last test failed is not used: failed EMAIL_NOT_CONNECTED, nothing sent", async () => {
    expect.hasAssertions();
    const provider = new InMemoryStoreEmailProvider();
    provider.failNext("EMAIL_KEY_REJECTED", "API key is invalid");
    const app = wireNotifications(
      { serializer: new InMemoryEventSerializer(), idGenerator: ids(), clock },
      {
        store: {
          get: () => Promise.resolve({ storeName: "S", contactEmail: null, defaultLocale: "en" }),
        },
        emailVault: testEmailVault(),
        emailProvider: provider,
        recipients: {
          resolve: () => Promise.resolve({ name: "Sara", email: "sara@c.test", language: null }),
        },
      },
    );
    const saved = await app.emailConnection.save({
      tenantId: TENANT,
      expectedVersion: null,
      kind: "resend",
      fromEmail: "shop@nusuj.com",
      apiKey: STORE_KEY,
      actorEmail: "staff@nusuj.com",
    });
    expect(saved).toMatchObject({ status: 200, body: { connection: { status: "failed" } } });
    provider.calls.length = 0;
    const result = await app.notifier.execute(request());
    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(provider.calls).toHaveLength(0);
  });

  it("a provider that refuses is a sanitized code on the row and the connection's last error: never the address, body or key", async () => {
    expect.hasAssertions();
    const { app, provider, logs } = await setup();
    provider.failNext(
      "EMAIL_SENDER_REJECTED",
      `The nusuj.com domain is not verified. to sara@customer.test key ${STORE_KEY}`,
    );
    const result = await app.notifier.execute(request());
    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    const notification = await row(app, result.ok ? result.value.notificationId : "");
    expect(notification.attempts.at(-1)?.providerRef).toBe("EMAIL_SENDER_REJECTED");
    const connection = await app.emailConnection.get({ tenantId: TENANT });
    const body = JSON.stringify(connection.body);
    expect(body).toContain("domain is not verified");
    expect(body).not.toContain("sara@customer.test");
    expect(body).not.toContain(STORE_KEY);
    expect(connection.body).toMatchObject({
      connection: { status: "connected", lastErrorAt: "2026-11-26T10:00:00.000Z" },
    });
    const everything = JSON.stringify({ logs, history: notification.history.map((h) => h.reason) });
    expect(everything).not.toContain("sara@customer.test");
    expect(everything).not.toContain(STORE_KEY);
    expect(logs).toEqual([
      {
        message: "notification email not sent",
        fields: { template: "order_confirmation", reason: "EMAIL_SENDER_REJECTED" },
      },
    ]);
  });

  it("an adapter that throws becomes a short code: nothing it said is kept", async () => {
    expect.hasAssertions();
    const { app, provider, logs } = await setup();
    provider.throwNext();
    const result = await app.notifier.execute(request());
    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    const notification = await row(app, result.ok ? result.value.notificationId : "");
    expect(notification.attempts.at(-1)?.providerRef).toBe("EMAIL_PROVIDER_UNAVAILABLE");
    const everything = JSON.stringify({ logs, history: notification.history.map((h) => h.reason) });
    expect(everything).not.toContain(STORE_KEY);
    expect(everything).not.toContain("boom");
    const connection = await app.emailConnection.get({ tenantId: TENANT });
    expect(JSON.stringify(connection.body)).not.toContain(STORE_KEY);
  });

  it("one tenant's connection is never used for another tenant's mail", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    const result = await app.notifier.execute(request({ tenantId: "tenant-b" }));
    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(sent).toHaveLength(0);
  });

  it("stores no address and no rendered body on the notification row", async () => {
    expect.hasAssertions();
    const { app } = await setup();
    const result = await app.notifier.execute(request());
    const notification = await row(app, result.ok ? result.value.notificationId : "");
    const stored = JSON.stringify({
      recipient: notification.recipient.customerRef,
      template: notification.template,
      variables: notification.variables,
      attempts: notification.attempts.map((a) => a.providerRef),
    });
    expect(stored).not.toContain("@");
    expect(stored).not.toContain("Thanks for your order");
    expect(stored).not.toContain("Sara");
    expect(notification.template.bodyPattern).toBe("[[order_confirmation]]");
  });

  it("fails RECIPIENT_NOT_FOUND for an unknown customer and sends nothing", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    const result = await app.notifier.execute(request({ recipientRef: "ghost" }));
    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(sent).toHaveLength(0);
    const notification = await row(app, result.ok ? result.value.notificationId : "");
    expect(notification.attempts.at(-1)?.providerRef).toBe("RECIPIENT_NOT_FOUND");
  });

  it("draft invoice: the link is used for the send and never stored; without it the send fails", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    const link = "https://shop.example/c/SECRET-TOKEN";
    const result = await app.notifier.execute(
      request({
        template: "draft_order_invoice",
        eventKey: "draft-1:2026-12-26",
        sourceRef: "draft:d-1",
        variables: { currency: "EGP", total_minor: "95000", order_json: ORDER_JSON },
        transient: { invoice_url: link },
      }),
    );
    expect(result).toMatchObject({ ok: true, value: { status: "sent" } });
    expect(sent[0]!.text).toContain(link);
    expect(sent[0]!.html).toContain(`href="${link}"`);
    const notification = await row(app, result.ok ? result.value.notificationId : "");
    expect(JSON.stringify(notification.variables)).not.toContain("SECRET-TOKEN");

    const missing = await app.notifier.execute(
      request({ template: "draft_order_invoice", eventKey: "draft-2", variables: orderVars }),
    );
    expect(missing).toMatchObject({ ok: true, value: { status: "failed" } });
    const failed = await row(app, missing.ok ? missing.value.notificationId : "");
    expect(failed.attempts.at(-1)?.providerRef).toBe("MISSING_VARIABLE");
  });

  it("a draft with no customer record is mailed at the one-off address that exists only for the send", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    const result = await app.notifier.execute(
      request({
        template: "draft_order_invoice",
        eventKey: "draft-3",
        recipientRef: "draft:d-3",
        transient: {
          invoice_url: "https://shop.example/c/t",
          recipient_email: "guest@buyer.test",
          recipient_name: "Guest",
        },
      }),
    );
    expect(sent[0]!.to).toBe("guest@buyer.test");
    const notification = await row(app, result.ok ? result.value.notificationId : "");
    expect(JSON.stringify(notification)).not.toContain("guest@buyer.test");
  });

  it("staff new order: one mail per configured recipient, addressed by hash on the rows", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    await app.settings.updateSettings({
      tenantId: TENANT,
      expectedVersion: null,
      values: {
        senderEmail: null,
        staffRecipients: ["owner@shop.test", "ops@shop.test"],
        disabledTemplates: [],
      },
    });
    const results = await app.notifier.executeForStaff({
      tenantId: TENANT,
      template: "staff_new_order",
      eventKey: "order-1",
      sourceRef: "orders:#1042",
      variables: { ...orderVars, customer_ref: "cust-1" },
    });
    expect(results).toHaveLength(2);
    expect(sent.map((m) => m.to).sort()).toEqual(["ops@shop.test", "owner@shop.test"]);
    expect(sent[0]!.subject).toBe("New order #1042 on Nusuj Store");
    expect(sent[0]!.text).toContain("Sara placed order #1042");
    const first = results[0]!;
    const notification = await row(app, first.ok ? first.value.notificationId : "");
    expect(notification.recipient.customerRef).toBe(staffRecipientRef("owner@shop.test"));
    expect(JSON.stringify(notification.recipient)).not.toContain("@");

    // the same event again: nothing new
    await app.notifier.executeForStaff({
      tenantId: TENANT,
      template: "staff_new_order",
      eventKey: "order-1",
      sourceRef: "orders:#1042",
      variables: { ...orderVars, customer_ref: "cust-1" },
    });
    expect(sent).toHaveLength(2);
  });

  it("staff new order with nobody configured records nothing", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    const results = await app.notifier.executeForStaff({
      tenantId: TENANT,
      template: "staff_new_order",
      eventKey: "order-9",
      sourceRef: "orders:#9",
      variables: orderVars,
    });
    expect(results).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("a staff recipient removed after the row was created fails RECIPIENT_NOT_FOUND", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    const result = await app.notifier.execute({
      ...request({ template: "staff_new_order" }),
      recipientRef: staffRecipientRef("gone@shop.test"),
    });
    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(sent).toHaveLength(0);
  });

  it("keeps each tenant's mail, settings and templates apart", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    await app.settings.putTemplate({
      tenantId: "tenant-b",
      key: "order_confirmation",
      locale: "en",
      subject: "B only",
      body: "B",
    });
    await app.notifier.execute(request());
    expect(sent[0]!.subject).toBe("Order #1042 confirmed");
  });
});

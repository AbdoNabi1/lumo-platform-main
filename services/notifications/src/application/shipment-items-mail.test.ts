import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireNotifications } from "../composition";
import { TEMPLATE_CATALOGUE } from "../domain/messaging/template-catalogue";
import { InMemoryStoreEmailProvider } from "../infrastructure/in-memory-store-email-provider";
import { testEmailVault } from "../testing/email-connection-doubles";
import { STORE_KEY } from "../testing/store-email-fixture";
import type { StoreEmailMessage } from "./email-connection-ports";
import { copyFor, renderSample } from "./messaging-support";

/**
 * Wave 3b-1b-2 (C4 §3): the `shipping_confirmation` mail describes THIS shipment, never the whole order.
 * Through the real templated notifier + provider + renderer (the same wiring the production mail takes).
 */
const TENANT = "tenant-a";
const clock: Clock = { now: () => new Date("2026-12-14T10:00:00.000Z") };
const ids = (): IdGenerator => {
  let counter = 0;
  return { generate: () => `id-${(counter += 1)}` };
};

async function setup(language: string | null = null) {
  const provider = new InMemoryStoreEmailProvider();
  const sent: StoreEmailMessage[] = [];
  const originalSend = provider.send.bind(provider);
  provider.send = (credentials, message) => {
    sent.push(message);
    return originalSend(credentials, message);
  };
  const app = wireNotifications(
    { serializer: new InMemoryEventSerializer(), idGenerator: ids(), clock },
    {
      store: {
        get: () =>
          Promise.resolve({
            storeName: "Nusuj Store",
            contactEmail: "shop@gmail.com",
            defaultLocale: "en",
          }),
      },
      emailVault: testEmailVault(),
      emailProvider: provider,
      recipients: {
        resolve: () => Promise.resolve({ name: "Sara", email: "sara@customer.test", language }),
      },
      log: { warn: () => undefined },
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
  expect(saved.status).toBe(200);
  sent.length = 0;
  return { app, sent };
}

const shipmentJson = (
  lines: readonly { name: string; variantTitle: string | null; quantity: number }[],
  more = 0,
) => JSON.stringify({ lines, more });

const dispatch = (
  app: Awaited<ReturnType<typeof setup>>["app"],
  fulfillmentOrderId: string,
  extra: Readonly<Record<string, string>> = {},
) =>
  app.notifier.execute({
    tenantId: TENANT,
    template: "shipping_confirmation",
    eventKey: `${fulfillmentOrderId}:shipped`,
    sourceRef: "fulfillment:#1042",
    recipientRef: "cust-1",
    variables: { order_number: "#1042", customer_ref: "cust-1", ...extra },
  });

describe("shipping_confirmation default copy (O-7: neutral, partial-honest)", () => {
  it("lists the shipment_items block and puts it before the tracking details in both languages", () => {
    expect.hasAssertions();
    const definition = TEMPLATE_CATALOGUE.shipping_confirmation;
    expect(definition.variables).toContainEqual({
      name: "shipment_items",
      kind: "block",
      sample: "",
    });
    for (const locale of ["en", "ar"] as const) {
      expect(
        definition.defaults[locale].body.endsWith("{{shipment_items}}{{tracking_details}}"),
      ).toBe(true);
    }
  });

  it("never claims the whole order shipped, and pins the approved copy", () => {
    expect.hasAssertions();
    const { en, ar } = TEMPLATE_CATALOGUE.shipping_confirmation.defaults;
    expect(en.subject).toBe("Items from your order {{order_number}} are on their way");
    expect(en.body).toBe(
      "Hi {{customer_name}},\n\nItems from your order {{order_number}} from {{store_name}} have shipped.{{shipment_items}}{{tracking_details}}",
    );
    expect(ar.subject).toBe("أصناف من طلبك {{order_number}} في الطريق إليك");
    expect(ar.body).toBe(
      "أهلاً {{customer_name}}،\n\nتم شحن أصناف من طلبك رقم {{order_number}} من {{store_name}}.{{shipment_items}}{{tracking_details}}",
    );
    for (const copy of [en, ar]) {
      expect(`${copy.subject} ${copy.body}`).not.toMatch(
        /Good news|Your order|has shipped|طلبك رقم .* تم شحن|أخبار سارة/,
      );
    }
  });

  it("the Settings preview shows the items block with the sample shipment, in both languages", () => {
    expect.hasAssertions();
    const en = renderSample(
      "shipping_confirmation",
      "en",
      copyFor("shipping_confirmation", "en", null),
      "Nusuj",
    );
    expect(en.text).toContain(
      "Items in this shipment:\n1 × Linen shirt (M / Blue)\n1 × Cotton scarf",
    );
    expect(en.unknownVariables).toEqual([]);
    const ar = renderSample(
      "shipping_confirmation",
      "ar",
      copyFor("shipping_confirmation", "ar", null),
      "Nusuj",
    );
    expect(ar.text).toContain("المنتجات في هذه الشحنة:\n1 × Linen shirt (M / Blue)");
  });
});

describe("the shipment mail through the real notifier", () => {
  it("lists exactly this shipment's items, HTML-escaped, then the tracking lines", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();

    const result = await dispatch(app, "ff-1", {
      tracking_number: "TRK-1",
      carrier: "Local Courier",
      shipment_items_json: shipmentJson(
        [
          { name: "Wagon <b>", variantTitle: "Red", quantity: 2 },
          { name: "Scarf", variantTitle: null, quantity: 1 },
        ],
        3,
      ),
    });

    expect(result).toMatchObject({ ok: true, value: { status: "sent", deduplicated: false } });
    const mail = sent[0]!;
    expect(mail.subject).toBe("Items from your order #1042 are on their way");
    expect(mail.text).toBe(
      [
        "Hi Sara,",
        "",
        "Items from your order #1042 from Nusuj Store have shipped.",
        "",
        "Items in this shipment:",
        "2 × Wagon <b> (Red)",
        "1 × Scarf",
        "+3 more",
        "",
        "Carrier: Local Courier",
        "Tracking number: TRK-1",
      ].join("\n"),
    );
    expect(mail.html).toContain("2 × Wagon &lt;b&gt; (Red)");
    expect(mail.html).not.toContain("<b>");
  });

  it("writes the block in Arabic for an Arabic customer, with the approved Arabic copy", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup("ar");

    await dispatch(app, "ff-1", {
      shipment_items_json: shipmentJson([{ name: "عربة", variantTitle: null, quantity: 2 }], 1),
    });

    const mail = sent[0]!;
    expect(mail.subject).toBe("أصناف من طلبك #1042 في الطريق إليك");
    expect(mail.text).toContain("المنتجات في هذه الشحنة:\n2 × عربة\nو1 أخرى");
    expect(mail.html).toContain('dir="rtl"');
  });

  it("a no-tracking dispatch stays honest: the items block, no tracking labels", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();

    await dispatch(app, "ff-1", {
      shipment_items_json: shipmentJson([{ name: "Wagon", variantTitle: null, quantity: 2 }]),
    });

    expect(sent[0]!.text).toContain("Items in this shipment:\n2 × Wagon");
    expect(sent[0]!.text).not.toMatch(/Tracking|Carrier/);
  });

  it("two partial dispatches are two mails with their OWN items; a replay of either adds none", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    const first = {
      shipment_items_json: shipmentJson([{ name: "Wagon", variantTitle: null, quantity: 2 }]),
    };
    const second = {
      shipment_items_json: shipmentJson([
        { name: "Wagon", variantTitle: null, quantity: 3 },
        { name: "Scarf", variantTitle: null, quantity: 2 },
      ]),
    };

    expect(await dispatch(app, "ff-1", first)).toMatchObject({
      ok: true,
      value: { deduplicated: false },
    });
    expect(await dispatch(app, "ff-2", second)).toMatchObject({
      ok: true,
      value: { deduplicated: false },
    });
    expect(await dispatch(app, "ff-1", first)).toMatchObject({
      ok: true,
      value: { deduplicated: true },
    });
    expect(await dispatch(app, "ff-2", second)).toMatchObject({
      ok: true,
      value: { deduplicated: true },
    });

    expect(sent).toHaveLength(2);
    expect(sent[0]!.text).toContain("2 × Wagon");
    expect(sent[0]!.text).not.toContain("Scarf");
    expect(sent[1]!.text).toContain("3 × Wagon\n2 × Scarf");
    expect(sent[1]!.text).not.toContain("2 × Wagon");
  });

  it("a malformed or missing shipment_items_json still sends the mail, with the block empty (no heading)", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();

    await dispatch(app, "ff-1", { shipment_items_json: "{not json" });
    await dispatch(app, "ff-2", {
      shipment_items_json: JSON.stringify({ lines: "nope", more: 1 }),
    });
    await dispatch(app, "ff-3");

    expect(sent).toHaveLength(3);
    for (const mail of sent) {
      expect(mail.text).not.toContain("Items in this shipment");
      expect(mail.text.endsWith("have shipped.")).toBe(true);
    }
  });

  it("a saved custom template is untouched: old wording and old variables keep rendering, no block unless it asks", async () => {
    expect.hasAssertions();
    const { app, sent } = await setup();
    await app.settings.putTemplate({
      tenantId: TENANT,
      key: "shipping_confirmation",
      locale: "en",
      subject: "Shipped: {{order_number}}",
      body: "Your order has shipped. {{tracking_number}} via {{carrier}}.",
    });

    await dispatch(app, "ff-1", {
      tracking_number: "TRK-9",
      carrier: "Bosta",
      shipment_items_json: shipmentJson([{ name: "Wagon", variantTitle: null, quantity: 2 }]),
    });

    expect(sent[0]!.subject).toBe("Shipped: #1042");
    expect(sent[0]!.text).toBe("Your order has shipped. TRK-9 via Bosta.");

    await app.settings.putTemplate({
      tenantId: TENANT,
      key: "shipping_confirmation",
      locale: "en",
      subject: "Shipped: {{order_number}}",
      body: "Shipped:{{shipment_items}}",
    });
    await dispatch(app, "ff-2", {
      shipment_items_json: shipmentJson([{ name: "Wagon", variantTitle: null, quantity: 2 }]),
    });
    expect(sent[1]!.text).toBe("Shipped:\n\nItems in this shipment:\n2 × Wagon");
  });
});

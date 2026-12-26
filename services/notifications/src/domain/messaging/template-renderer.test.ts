import { describe, expect, it } from "vitest";
import { chooseLocale, TEMPLATE_CATALOGUE } from "./template-catalogue";
import { escapeHtml, formatMoney, renderTemplate, type OrderBlockData } from "./template-renderer";

const order: OrderBlockData = {
  currency: "EGP",
  lines: [
    {
      name: "<script>alert(1)</script> Shirt",
      variantTitle: "M & L",
      quantity: 2,
      unitAmountMinor: 45000,
    },
  ],
  subtotalMinor: 90000,
  shippingMinor: 5000,
  totalMinor: 95000,
};

function render(overrides: Partial<Parameters<typeof renderTemplate>[0]> = {}) {
  const definition = TEMPLATE_CATALOGUE.order_confirmation;
  return renderTemplate({
    subject: definition.defaults.en.subject,
    body: definition.defaults.en.body,
    locale: "en",
    storeName: "Nusuj",
    variables: { order_number: "#1", customer_name: "Sara", store_name: "Nusuj" },
    catalogueVariables: definition.variables,
    order,
    ...overrides,
  });
}

/** Wave 3b-4b: the mail a customer gets when staff edit their order. */
describe("the order_updated template", () => {
  const variables = { order_number: "#1042", customer_name: "Sara", store_name: "Nusuj" };
  const updated = (locale: "en" | "ar") => {
    const definition = TEMPLATE_CATALOGUE.order_updated;
    return renderTemplate({
      subject: definition.defaults[locale].subject,
      body: definition.defaults[locale].body,
      locale,
      storeName: "Nusuj",
      variables,
      catalogueVariables: definition.variables,
    });
  };

  it("is a customer mail with the order's lines and totals", () => {
    expect.hasAssertions();
    const definition = TEMPLATE_CATALOGUE.order_updated;
    expect(definition.audience).toBe("customer");
    expect(definition.variables.map((variable) => variable.name)).toEqual([
      "customer_name",
      "order_number",
      "store_name",
      "order_total",
      "line_items",
      "order_totals",
    ]);
  });

  it("says in English and in Arabic that the order was updated", () => {
    expect.hasAssertions();
    expect(definitionOf("en")).toEqual({
      subject: "Order {{order_number}} was updated",
      body: "Hi {{customer_name}},\n\nWe updated your order {{order_number}} from {{store_name}}. This is your order now:\n\n{{line_items}}\n\n{{order_totals}}\n\nIf something is not right, just reply to this email.",
    });
    expect(definitionOf("ar")).toEqual({
      subject: "تم تعديل طلبك {{order_number}}",
      body: "أهلاً {{customer_name}}،\n\nعدّلنا طلبك رقم {{order_number}} من {{store_name}}. طلبك أصبح كالتالي:\n\n{{line_items}}\n\n{{order_totals}}\n\nإذا وجدت أي خطأ، ردّ على هذه الرسالة.",
    });
    expect(updated("en").subject).toBe("Order #1042 was updated");
    expect(updated("ar").subject).toBe("تم تعديل طلبك #1042");
    expect([...updated("en").unknownVariables, ...updated("ar").unknownVariables]).toEqual([]);
  });
  const definitionOf = (locale: "en" | "ar") => TEMPLATE_CATALOGUE.order_updated.defaults[locale];
});

describe("renderTemplate", () => {
  it("escapes a <script> in a product name inside the line-items block", () => {
    expect.hasAssertions();
    const rendered = render();
    expect(rendered.html).not.toContain("<script>");
    expect(rendered.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; Shirt");
    expect(rendered.html).toContain("M &amp; L");
  });

  it("escapes every variable value, and the store name, in the HTML part", () => {
    expect.hasAssertions();
    const rendered = render({
      storeName: "<img src=x onerror=1>",
      variables: { order_number: "#1", customer_name: '"><b>x</b>', store_name: "a&b" },
    });
    expect(rendered.html).not.toContain("<img");
    expect(rendered.html).not.toContain("<b>x</b>");
    expect(rendered.html).toContain("&quot;&gt;&lt;b&gt;x&lt;/b&gt;");
    expect(rendered.html).toContain("a&amp;b");
  });

  it("labels a tax that is inside the prices as included, in both languages", () => {
    expect.hasAssertions();
    const taxed: OrderBlockData = { ...order, taxMinor: 100 };
    const inside: OrderBlockData = { ...taxed, taxIncluded: true };
    expect(render({ order: inside }).text).toContain("Taxes (included): ");
    expect(render({ order: inside, locale: "ar" }).text).toContain("الضرائب (ضمن الأسعار): ");
    expect(render({ order: taxed }).text).toContain("Taxes: ");
    expect(render({ order: taxed, locale: "ar" }).text).toContain("الضرائب: ");
  });

  it("says nothing of a tax inside the prices that comes to 0", () => {
    expect.hasAssertions();
    const none: OrderBlockData = { ...order, taxMinor: 0 };
    expect(render({ order: { ...none, taxIncluded: true } }).text).not.toContain("Taxes");
    expect(render({ order: none }).text).toContain("Taxes: ");
  });

  it("treats the merchant's own body as plain text, never HTML", () => {
    expect.hasAssertions();
    const rendered = render({ body: "<h1>Hi</h1> {{customer_name}}\nline two" });
    expect(rendered.html).not.toContain("<h1>");
    expect(rendered.html).toContain("&lt;h1&gt;Hi&lt;/h1&gt; Sara<br>line two");
  });

  it("renders an unknown variable as nothing and reports it", () => {
    expect.hasAssertions();
    const rendered = render({ body: "A {{nope}} B {{order_number}}", subject: "S {{also_nope}}" });
    expect(rendered.html).toContain("A  B #1");
    expect(rendered.text).toBe("A  B #1");
    expect(rendered.subject).toBe("S");
    expect([...rendered.unknownVariables].sort()).toEqual(["also_nope", "nope"]);
  });

  it("renders a known variable with no value as nothing without reporting it", () => {
    expect.hasAssertions();
    const rendered = render({ body: "x{{customer_name}}y", variables: {} });
    expect(rendered.text).toBe("xy");
    expect(rendered.unknownVariables).toEqual([]);
  });

  it("keeps a CR/LF out of the subject so it cannot start a new header", () => {
    expect.hasAssertions();
    const rendered = render({
      subject: "Order {{customer_name}}",
      variables: { customer_name: "Sara\r\nBcc: attacker@example.com" },
    });
    expect(rendered.subject).not.toMatch(/[\r\n]/);
    expect(rendered.subject).toBe("Order Sara Bcc: attacker@example.com");
  });

  it("leaves a block out of the subject", () => {
    expect.hasAssertions();
    expect(render({ subject: "x {{line_items}} y" }).subject).toBe("x y");
  });

  it("links an http(s) url variable and keeps anything else inert", () => {
    expect.hasAssertions();
    const definition = TEMPLATE_CATALOGUE.shipping_confirmation;
    const run = (url: string) =>
      renderTemplate({
        subject: "s",
        body: "{{tracking_url}}",
        locale: "en",
        storeName: "S",
        variables: { tracking_url: url },
        catalogueVariables: definition.variables,
      });
    expect(run("https://example.com/t?a=1&b=2").html).toContain(
      '<a href="https://example.com/t?a=1&amp;b=2">https://example.com/t?a=1&amp;b=2</a>',
    );
    expect(run("javascript:alert(1)").html).not.toContain("<a ");
    expect(run('https://x.com/"onmouseover="x').html).not.toContain('"onmouseover');
  });

  it("writes Arabic mail right-to-left with Arabic default copy", () => {
    expect.hasAssertions();
    const definition = TEMPLATE_CATALOGUE.order_confirmation;
    const rendered = render({
      locale: "ar",
      subject: definition.defaults.ar.subject,
      body: definition.defaults.ar.body,
    });
    expect(rendered.html).toContain('lang="ar" dir="rtl"');
    expect(rendered.subject).toBe("تم تأكيد طلبك #1");
  });

  it("builds the order totals block with a store-currency amount", () => {
    expect.hasAssertions();
    const rendered = render({ body: "{{order_totals}}" });
    expect(rendered.text).toContain("Total:");
    expect(rendered.text).toContain("950");
  });
});

describe("chooseLocale", () => {
  it("prefers the customer's language, then the store default, then English", () => {
    expect.hasAssertions();
    expect(chooseLocale("ar", "en")).toBe("ar");
    expect(chooseLocale("en-GB", "ar")).toBe("en");
    expect(chooseLocale(null, "ar")).toBe("ar");
    expect(chooseLocale("fr", "de")).toBe("en");
    expect(chooseLocale(undefined, undefined)).toBe("en");
  });
});

describe("formatMoney / escapeHtml", () => {
  it("formats minor units with the currency's own digits", () => {
    expect.hasAssertions();
    expect(formatMoney(125000, "EGP", "en")).toMatch(/1,250\.00/);
    expect(formatMoney(500, "JPY", "en")).toMatch(/500/);
  });

  it("escapes the five HTML-significant characters", () => {
    expect.hasAssertions();
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
  });
});

describe("tracking_details block (shipping_confirmation)", () => {
  const definition = TEMPLATE_CATALOGUE.shipping_confirmation;
  const shipped = (
    variables: Record<string, string>,
    locale: "en" | "ar" = "en",
    copy: { subject?: string; body?: string } = {},
  ) =>
    renderTemplate({
      subject: copy.subject ?? definition.defaults[locale].subject,
      body: copy.body ?? definition.defaults[locale].body,
      locale,
      storeName: "Nusuj",
      variables: { order_number: "#1", customer_name: "Sara", store_name: "Nusuj", ...variables },
      catalogueVariables: definition.variables,
    });

  it("lists tracking_details as a block and both defaults end with it, without literal labels", () => {
    expect.hasAssertions();
    expect(definition.variables).toContainEqual({
      name: "tracking_details",
      kind: "block",
      sample: "",
    });
    for (const locale of ["en", "ar"] as const) {
      const { body } = definition.defaults[locale];
      expect(body.endsWith("{{tracking_details}}")).toBe(true);
      expect(body).not.toContain("{{tracking_number}}");
      expect(body).not.toContain("{{tracking_url}}");
    }
    for (const name of ["tracking_number", "tracking_url", "carrier"]) {
      expect(definition.variables.map((v) => v.name)).toContain(name);
    }
  });

  it.each(["en", "ar"] as const)(
    "%s: no tracking facts → no label, no trailing blank lines",
    (locale) => {
      expect.hasAssertions();
      const rendered = shipped({}, locale);
      expect(rendered.text).not.toMatch(/Tracking|Carrier|التتبع|الشحن:/);
      expect(rendered.text.endsWith(".")).toBe(true);
      expect(rendered.unknownVariables).toEqual([]);
    },
  );

  it("en: number only, link only, both, carrier only", () => {
    expect.hasAssertions();
    expect(shipped({ tracking_number: "TRK-1" }).text).toMatch(
      /shipped\.\n\nTracking number: TRK-1$/,
    );
    const link = shipped({ tracking_url: "https://track.example/a?x=1&y=2" });
    expect(link.text).toMatch(/shipped\.\n\nTracking link: https:\/\/track\.example\/a\?x=1&y=2$/);
    expect(link.html).toContain(
      '<a href="https://track.example/a?x=1&amp;y=2">https://track.example/a?x=1&amp;y=2</a>',
    );
    expect(link.text).not.toContain("Tracking number");
    const both = shipped({
      carrier: "Local Courier",
      tracking_number: "TRK-1",
      tracking_url: "https://track.example/1",
    });
    expect(both.text).toMatch(
      /shipped\.\n\nCarrier: Local Courier\nTracking number: TRK-1\nTracking link: https:\/\/track\.example\/1$/,
    );
    expect(both.html).toContain("<br><br>Carrier: Local Courier<br>Tracking number: TRK-1<br>");
    const carrierOnly = shipped({ carrier: "Local Courier" });
    expect(carrierOnly.text).toMatch(/\n\nCarrier: Local Courier$/);
    expect(carrierOnly.text).not.toContain("Tracking");
  });

  it("ar: Arabic labels, right-to-left, per-line only for present values", () => {
    expect.hasAssertions();
    const rendered = shipped(
      { carrier: "ناقل محلي", tracking_number: "TRK-1", tracking_url: "https://track.example/1" },
      "ar",
    );
    expect(rendered.text).toContain(
      "\n\nشركة الشحن: ناقل محلي\nرقم التتبع: TRK-1\nرابط التتبع: https://track.example/1",
    );
    expect(rendered.html).toContain('dir="rtl"');
    expect(shipped({ tracking_number: "TRK-1" }, "ar").text).not.toContain("شركة الشحن");
  });

  it("a non-http link is dropped from the block (never a link, never inert text), the rest stays", () => {
    expect.hasAssertions();
    const rendered = shipped({ tracking_number: "TRK-1", tracking_url: "javascript:alert(1)" });
    expect(rendered.html).not.toContain("javascript");
    expect(rendered.html).not.toContain("<a ");
    expect(rendered.text).not.toContain("javascript");
    expect(rendered.text).toContain("Tracking number: TRK-1");
    expect(rendered.text).not.toContain("Tracking link");
  });

  it("HTML in the carrier name and number is escaped; control characters cannot break lines", () => {
    expect.hasAssertions();
    const rendered = shipped({
      carrier: '<img src=x onerror=1> & "Co"',
      tracking_number: "A\r\nBcc: x@y.z",
    });
    expect(rendered.html).not.toContain("<img");
    expect(rendered.html).toContain("&lt;img src=x onerror=1&gt; &amp; &quot;Co&quot;");
    expect(rendered.text).toContain("Tracking number: A Bcc: x@y.z");
  });

  it("a saved custom template that uses the old variables renders exactly as before", () => {
    expect.hasAssertions();
    const rendered = shipped(
      { tracking_number: "TRK-1", tracking_url: "https://track.example/1", carrier: "Bosta" },
      "en",
      { body: "Shipped via {{carrier}}.\nNo: {{tracking_number}}\n{{tracking_url}}" },
    );
    expect(rendered.text).toBe("Shipped via Bosta.\nNo: TRK-1\nhttps://track.example/1");
    expect(rendered.html).toContain('<a href="https://track.example/1">');
  });

  it("the block works without an order block, and a custom template may place it anywhere", () => {
    expect.hasAssertions();
    const rendered = shipped({ tracking_number: "TRK-1" }, "en", {
      body: "Hello {{tracking_details}} bye",
    });
    expect(rendered.text).toBe("Hello \n\nTracking number: TRK-1 bye");
  });

  it("a block in the subject renders nothing", () => {
    expect.hasAssertions();
    expect(
      shipped({ tracking_number: "TRK-1" }, "en", { subject: "S {{tracking_details}}" }).subject,
    ).toBe("S");
  });
});

describe("shipment_items block (shipping_confirmation, wave 3b-1b-2)", () => {
  const definition = TEMPLATE_CATALOGUE.shipping_confirmation;
  const shipped = (
    shipmentItems: Parameters<typeof renderTemplate>[0]["shipmentItems"],
    locale: "en" | "ar" = "en",
    body = "Shipped.{{shipment_items}}{{tracking_details}}",
  ) =>
    renderTemplate({
      subject: "S {{shipment_items}}",
      body,
      locale,
      storeName: "Nusuj",
      variables: { order_number: "#1", tracking_number: "TRK-1" },
      catalogueVariables: definition.variables,
      ...(shipmentItems === undefined ? {} : { shipmentItems }),
    });

  it("lists one line per item under the heading, plus '+n more', before the tracking lines", () => {
    expect.hasAssertions();
    const rendered = shipped({
      lines: [
        { name: "Wagon", variantTitle: "Red", quantity: 2 },
        { name: "Scarf", variantTitle: null, quantity: 1 },
      ],
      more: 2,
    });
    expect(rendered.text).toBe(
      "Shipped.\n\nItems in this shipment:\n2 × Wagon (Red)\n1 × Scarf\n+2 more\n\nTracking number: TRK-1",
    );
    expect(rendered.html).toContain(
      "Shipped.<br><br>Items in this shipment:<br>2 × Wagon (Red)<br>1 × Scarf<br>+2 more<br><br>Tracking number: TRK-1",
    );
    expect(rendered.unknownVariables).toEqual([]);
  });

  it("Arabic: its own heading and '+n more', right-to-left document", () => {
    expect.hasAssertions();
    const rendered = shipped({ lines: [{ name: "عربة", quantity: 2 }], more: 4 }, "ar");
    expect(rendered.text).toContain("المنتجات في هذه الشحنة:\n2 × عربة\nو4 أخرى");
    expect(rendered.html).toContain('dir="rtl"');
  });

  it("is EMPTY (no heading over nothing) when there is no data, no lines and no more", () => {
    expect.hasAssertions();
    expect(shipped(undefined).text).toBe("Shipped.\n\nTracking number: TRK-1");
    expect(shipped({ lines: [], more: 0 }).text).toBe("Shipped.\n\nTracking number: TRK-1");
  });

  it("a count with no resolvable names still says how many more items are in the shipment", () => {
    expect.hasAssertions();
    expect(shipped({ lines: [], more: 3 }).text).toContain("Items in this shipment:\n+3 more");
  });

  it("escapes names in the HTML part and keeps each item on its own line", () => {
    expect.hasAssertions();
    const rendered = shipped({
      lines: [
        { name: "<img src=x onerror=1>\r\nBcc: x@y.z", variantTitle: '"Co" & Sons', quantity: 1 },
      ],
      more: 0,
    });
    expect(rendered.html).toContain(
      "1 × &lt;img src=x onerror=1&gt; Bcc: x@y.z (&quot;Co&quot; &amp; Sons)",
    );
    expect(rendered.html).not.toContain("<img");
    expect(rendered.text).toContain('1 × <img src=x onerror=1> Bcc: x@y.z ("Co" & Sons)');
    expect(rendered.text.split("\n").filter((line) => line.startsWith("Bcc"))).toEqual([]);
  });

  it("skips an invalid quantity or an empty name instead of printing a broken line", () => {
    expect.hasAssertions();
    const rendered = shipped({
      lines: [
        { name: "Wagon", quantity: 0 },
        { name: "  ", quantity: 2 },
        { name: "Scarf", quantity: 1.5 },
        { name: "Hat", quantity: 1 },
      ],
      more: 0,
    });
    expect(rendered.text).toContain("Items in this shipment:\n1 × Hat\n\nTracking number");
    expect(rendered.text).not.toMatch(/Wagon|Scarf/);
  });

  it("a block in the subject renders nothing; a custom template that does not use it is unchanged", () => {
    expect.hasAssertions();
    expect(shipped({ lines: [{ name: "Wagon", quantity: 1 }], more: 0 }).subject).toBe("S");
    expect(
      shipped({ lines: [{ name: "Wagon", quantity: 1 }], more: 0 }, "en", "Your order has shipped.")
        .text,
    ).toBe("Your order has shipped.");
  });
});

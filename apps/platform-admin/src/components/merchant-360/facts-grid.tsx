import type { ReactElement, ReactNode } from "react";
import { Badge, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type { PlatformMerchantFacts } from "@/lib/api/platform";
import { formatNumber, formatUtcDateTime } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";
import { FactValue } from "./fact-value";

function Cell({
  id,
  label,
  children,
}: {
  readonly id: keyof PlatformMerchantFacts;
  readonly label: string;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <div data-fact={id} className="space-y-1">
      <dt className="text-muted-foreground text-sm">{label}</dt>
      <dd className="text-foreground">{children}</dd>
    </div>
  );
}

/**
 * The store facts of one merchant. Every cell is exactly one of: the value, the per-fact "ok but
 * empty" text, or the `Unavailable` label with its reason (via `FactValue`). A fact that could not
 * be read is never shown as 0, "No" or an empty list. Counts go through `formatNumber(locale, …)`,
 * dates are UTC with the "UTC" suffix.
 */
export function FactsGrid({
  facts,
  locale,
  t,
}: {
  readonly facts: PlatformMerchantFacts;
  readonly locale: Locale;
  readonly t: Dictionary;
}): ReactElement {
  const labels = t.states.unavailable;
  const fact = t.merchant360.fact;
  const count = (value: number): ReactNode => formatNumber(locale, value);
  const yesNo = (value: boolean): ReactNode => (value ? t.merchant360.yes : t.merchant360.no);
  const code = (value: string): ReactNode => <bdi dir="auto">{value}</bdi>;
  const moment = (value: string): ReactNode => (
    <time dateTime={value}>{formatUtcDateTime(locale, value)}</time>
  );
  const keys = (values: readonly string[]): ReactNode => (
    <span className="flex flex-wrap gap-1.5">
      {values.map((value) => (
        <Badge key={value} variant="outline">
          <bdi dir="auto">{value}</bdi>
        </Badge>
      ))}
    </span>
  );

  return (
    <Card role="region" aria-label={t.merchant360.factsTitle}>
      <CardHeader>
        <CardTitle as="h2">{t.merchant360.factsTitle}</CardTitle>
        <p className="text-muted-foreground text-sm">{t.merchant360.factsNote}</p>
      </CardHeader>
      <CardContent>
        <dl className="grid gap-x-6 gap-y-5 sm:grid-cols-2 lg:grid-cols-3">
          <Cell id="siteType" label={fact.siteType.label}>
            <FactValue
              fact={facts.siteType}
              labels={labels}
              render={(value) => (value === "store" ? fact.siteType.store : fact.siteType.leadSite)}
            />
          </Cell>
          <Cell id="currency" label={fact.currency.label}>
            <FactValue fact={facts.currency} labels={labels} render={code} />
          </Cell>
          <Cell id="timezone" label={fact.timezone.label}>
            <FactValue fact={facts.timezone} labels={labels} render={code} />
          </Cell>
          <Cell id="staffCount" label={fact.staffCount.label}>
            <FactValue fact={facts.staffCount} labels={labels} render={count} />
          </Cell>
          <Cell id="lastStaffSignInAt" label={fact.lastStaffSignInAt.label}>
            <FactValue
              fact={facts.lastStaffSignInAt}
              labels={labels}
              render={moment}
              empty={fact.lastStaffSignInAt.empty}
            />
          </Cell>
          <Cell id="ordersPlaced" label={fact.ordersPlaced.label}>
            <FactValue fact={facts.ordersPlaced} labels={labels} render={count} />
          </Cell>
          <Cell id="lastOrderAt" label={fact.lastOrderAt.label}>
            <FactValue
              fact={facts.lastOrderAt}
              labels={labels}
              render={moment}
              empty={fact.lastOrderAt.empty}
            />
          </Cell>
          <Cell id="productCount" label={fact.productCount.label}>
            <FactValue fact={facts.productCount} labels={labels} render={count} />
          </Cell>
          <Cell id="customerCount" label={fact.customerCount.label}>
            <FactValue fact={facts.customerCount} labels={labels} render={count} />
          </Cell>
          <Cell id="enabledPaymentMethods" label={fact.enabledPaymentMethods.label}>
            <FactValue
              fact={facts.enabledPaymentMethods}
              labels={labels}
              render={keys}
              empty={fact.enabledPaymentMethods.empty}
            />
          </Cell>
          <Cell id="enabledCarriers" label={fact.enabledCarriers.label}>
            <FactValue
              fact={facts.enabledCarriers}
              labels={labels}
              render={keys}
              empty={fact.enabledCarriers.empty}
            />
          </Cell>
          <Cell id="themePublished" label={fact.themePublished.label}>
            <FactValue fact={facts.themePublished} labels={labels} render={yesNo} />
          </Cell>
          <Cell id="shippingZoneCount" label={fact.shippingZoneCount.label}>
            <FactValue fact={facts.shippingZoneCount} labels={labels} render={count} />
          </Cell>
          <Cell id="customDomainVerified" label={fact.customDomainVerified.label}>
            <FactValue fact={facts.customDomainVerified} labels={labels} render={yesNo} />
          </Cell>
        </dl>
      </CardContent>
    </Card>
  );
}

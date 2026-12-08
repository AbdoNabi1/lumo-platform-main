import type { ReactElement } from "react";
import { Badge, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { Unavailable } from "@/components/states/unavailable";
import type { Fact, PlatformMerchantDomain } from "@/lib/api/platform";
import type { Dictionary } from "@/messages/en";

/**
 * The merchant's domains. Primary and verified are said in words on every row (a coloured badge
 * alone would be lost on a grey-scale screen or to a screen reader); hosts sit in
 * `<bdi dir="auto">`. An unreadable list shows the unavailable label, never "no domains".
 */
export function DomainsList({
  domains,
  t,
}: {
  readonly domains: Fact<readonly PlatformMerchantDomain[]>;
  readonly t: Dictionary;
}): ReactElement {
  const labels = t.merchant360.domains;
  return (
    <Card role="region" aria-label={labels.title}>
      <CardHeader>
        <CardTitle as="h2">{labels.title}</CardTitle>
      </CardHeader>
      <CardContent>
        {domains.status === "unavailable" ? (
          <Unavailable reason={domains.reason} labels={t.states.unavailable} />
        ) : domains.value.length === 0 ? (
          <p className="text-muted-foreground text-sm">{labels.empty}</p>
        ) : (
          <ul className="divide-border/50 divide-y">
            {domains.value.map((domain) => (
              <li
                key={domain.host}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0"
              >
                <bdi dir="auto" className="text-foreground font-medium">
                  {domain.host}
                </bdi>
                {domain.primary ? <Badge variant="accent">{labels.primary}</Badge> : null}
                <Badge variant={domain.verified ? "success" : "warning"}>
                  {domain.verified ? labels.verified : labels.notVerified}
                </Badge>
                <span className="text-muted-foreground text-sm">
                  {domain.kind === "platform" ? labels.platform : labels.custom}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

import type { ReactElement } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { StatusBadge } from "@/components/merchants/status-badge";
import type { PlatformMerchant360 } from "@/lib/api/platform";
import { formatUtcDateTime } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { merchantStatusLabel } from "@/lib/platform/merchant-status";
import type { Dictionary } from "@/messages/en";

/**
 * Who the merchant is: name, slug, id, status, creation date and the account holder's email (the
 * only staff email the platform admin shows). Every merchant-supplied string sits in
 * `<bdi dir="auto">`.
 */
export function ProfileCard({
  profile,
  owner,
  locale,
  t,
}: {
  readonly profile: PlatformMerchant360["profile"];
  readonly owner: PlatformMerchant360["owner"];
  readonly locale: Locale;
  readonly t: Dictionary;
}): ReactElement {
  const labels = t.merchant360.profile;
  return (
    <Card role="region" aria-label={labels.title}>
      <CardHeader>
        <CardTitle as="h2">{labels.title}</CardTitle>
      </CardHeader>
      <CardContent>
        <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground text-sm">{labels.name}</dt>
            <dd className="text-foreground font-medium">
              <bdi dir="auto">{profile.name}</bdi>
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-sm">{labels.slug}</dt>
            <dd>
              <bdi dir="auto">{profile.slug}</bdi>
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-sm">{labels.status}</dt>
            <dd>
              <StatusBadge status={profile.status} label={merchantStatusLabel(t, profile.status)} />
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-sm">{labels.created}</dt>
            <dd>
              <time dateTime={profile.createdAt}>
                {formatUtcDateTime(locale, profile.createdAt)}
              </time>
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-sm">{labels.owner}</dt>
            <dd>
              {owner === null ? (
                <span className="text-muted-foreground">{labels.noOwner}</span>
              ) : (
                <bdi dir="auto">{owner.email}</bdi>
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-sm">{labels.id}</dt>
            <dd className="text-muted-foreground text-sm">
              <bdi dir="auto">{profile.id}</bdi>
            </dd>
          </div>
        </dl>
      </CardContent>
    </Card>
  );
}

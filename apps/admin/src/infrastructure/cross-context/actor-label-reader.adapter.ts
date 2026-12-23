import { runReadScoped, type Database } from "@platform/db";
import type { ActorLabelReader } from "../../interfaces/actor-label-reader";

export interface PrismaActorLabelReaderDeps {
  readonly prisma: Database;
}

/**
 * Production `ActorLabelReader` (plan W3a-D5): the display names of the staff named on one history page, read from
 * Security's `principals.display_name` by `external_id` (what a staff `Principal.id` carries) in ONE tenant-scoped
 * query. Blank names, email addresses and a name that is only the
 * account's own id are skipped (the UI shows the localized "Staff"). Read-only; Inventory never writes Security.
 */
export class PrismaActorLabelReader implements ActorLabelReader {
  private readonly deps: PrismaActorLabelReaderDeps;

  constructor(deps: PrismaActorLabelReaderDeps) {
    this.deps = deps;
  }

  async labels(
    tenantId: string,
    externalIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const ids = [...new Set(externalIds)].filter((id) => id.length > 0);
    if (ids.length === 0) return new Map();
    const rows = await runReadScoped(this.deps.prisma, tenantId, (client) =>
      client.securityPrincipal.findMany({
        where: { tenantId, externalId: { in: ids } },
        select: { externalId: true, displayName: true },
      }),
    );
    const labels = new Map<string, string>();
    for (const row of rows) {
      const name = row.displayName.trim();
      // an invited or bootstrapped account is called by its email until someone renames it: that is not shown
      const isName = name.length > 0 && !name.includes("@") && name !== row.externalId;
      if (isName) labels.set(row.externalId, name);
    }
    return labels;
  }
}

/** Compositions with no database: nobody resolves, every actor shows as "Staff". */
export class NoActorLabels implements ActorLabelReader {
  labels(): Promise<ReadonlyMap<string, string>> {
    return Promise.resolve(new Map());
  }
}

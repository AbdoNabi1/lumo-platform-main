/**
 * Admin-owned private port (wave 3a-2, plan W3a-D5): the display label of the staff members named on a history page,
 * resolved with ONE batched lookup per page. Read-only. Deliberately NOT the `/staff` facade: an inventory viewer holds
 * no `staff:read` and must still see who changed a stock level, so the label is read here from the same security
 * principal rows without widening anyone's permissions. Principal ids are never returned to the client.
 */
export interface ActorLabelReader {
  /**
   * externalId → display label for the ids that resolve to a non-blank name. An id that is unknown, from another
   * tenant or blank is simply ABSENT (the UI then shows the localized "Staff"). One query per call; never throws for
   * an unknown id.
   */
  labels(tenantId: string, externalIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

/** What is logged when the lookup fails: the failure's own text can carry a name or an address. */
export const ACTOR_LABELS_UNAVAILABLE = "ACTOR_LABELS_UNAVAILABLE";

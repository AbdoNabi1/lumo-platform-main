/**
 * What may be shown as a staff member's name, or `null`. An account nobody named carries its email or its own id as a
 * display name, and an older API passes that on: neither is a name. Client-safe.
 */
export function staffLabel(
  label: string | null | undefined,
  actorId?: string | null,
): string | null {
  const name = label?.trim() ?? "";
  return name === "" || name.includes("@") || name === actorId ? null : name;
}

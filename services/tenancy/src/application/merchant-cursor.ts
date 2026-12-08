export const TENANT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function isTenantUuid(value: string): boolean {
  return TENANT_UUID.test(value);
}

/** Opaque keyset cursor over `(createdAt, id)`: unpadded base64url of `[isoCreatedAt, id]`. */
export function encodeMerchantCursor(cursor: {
  readonly createdAt: Date;
  readonly id: string;
}): string {
  return Buffer.from(JSON.stringify([cursor.createdAt.toISOString(), cursor.id]), "utf8").toString(
    "base64url",
  );
}

/**
 * `null` for anything that is not exactly what `encodeMerchantCursor` produces (bad base64url, bad
 * JSON, wrong arity, impossible or non-canonical date, non-UUID id). The id comes back lower-cased.
 */
export function decodeMerchantCursor(
  raw: string,
): { readonly createdAt: Date; readonly id: string } | null {
  if (!BASE64URL.test(raw)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [iso, id] = parsed as unknown[];
  if (typeof iso !== "string" || typeof id !== "string") return null;
  const createdAt = new Date(iso);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== iso) return null;
  if (!isTenantUuid(id)) return null;
  return { createdAt, id: id.toLowerCase() };
}

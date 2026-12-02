/**
 * Low-entropy, gitleaks-safe fixtures for the stock tests (contracts appendix §1). UUID-shaped so id validators and
 * `@db.Uuid` columns accept them, monotonic so keyset tests are deterministic.
 */
export const fid = (n: number): string =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

export const TENANT_A = "tenant-a";
export const TENANT_B = "tenant-b";
export const STAFF = {
  admin: "staff-1",
  viewer: "staff-2",
  operator: "staff-3",
  gone: "staff-9",
} as const;
export const FIXED_NOW = new Date("2026-12-02T10:00:00.000Z");

/** Products and variants (contracts appendix §1). */
export const P1 = fid(1);
export const V1 = fid(0x11);
export const P2 = fid(2);
export const V2A = fid(0x21);
export const V2B = fid(0x22);
export const V2C = fid(0x23);
export const P3 = fid(3);
export const V3A = fid(0x31);
export const V3B = fid(0x32);
export const P4 = fid(4);
export const V4 = fid(0x41);
export const P5 = fid(5);
export const V5 = fid(0x51);

/** Locations: W1, W2 active, W3 inactive. */
export const W1 = fid(0x101);
export const W2 = fid(0x102);
export const W3 = fid(0x103);

/** `InventoryItem` ids (`fid(0x201…)`). */
export const itemId = (n: number): string => fid(0x200 + n);

/** A counter returning `fid(0x301…)`, the injected `newHistoryId` of the tests. */
export function historyIdCounter(): () => string {
  let n = 0;
  return () => fid(0x300 + (n += 1));
}

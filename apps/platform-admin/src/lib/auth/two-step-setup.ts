export interface TwoStepSetup {
  readonly enrollmentId: string;
  readonly manualKey: string;
  readonly provisioningUri: string;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isTwoStepSetup(value: unknown): value is TwoStepSetup {
  return (
    isRecord(value) &&
    typeof value["enrollmentId"] === "string" &&
    value["enrollmentId"].length > 0 &&
    typeof value["manualKey"] === "string" &&
    value["manualKey"].length > 0 &&
    typeof value["provisioningUri"] === "string" &&
    value["provisioningUri"].startsWith("otpauth://")
  );
}
export function isBackupCodesBody(
  value: unknown,
): value is { readonly backupCodes: readonly string[] } {
  return (
    isRecord(value) &&
    Array.isArray(value["backupCodes"]) &&
    value["backupCodes"].every((code) => typeof code === "string")
  );
}
export function groupManualKey(key: string): string {
  return key.replace(/\s+/g, "").replace(/(.{4})(?=.)/g, "$1 ");
}

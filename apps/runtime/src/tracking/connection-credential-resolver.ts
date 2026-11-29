/**
 * Resolves `conn://<tenantId>/<platform>` credential references (Lead Site Part D1, Task 4).
 *
 * A shop's ad platform destination holds only that reference. At send time the secret is opened from the
 * sealed vault for exactly that tenant and platform and handed to the HTTP adapter, which presents it the way
 * the vendor expects and keeps it out of the recorded request. Any other reference (`vault://…`) goes to the
 * existing resolver untouched.
 *
 * Failure policy (two outcomes, never one): a missing or disabled connection resolves to `null` (the adapter
 * records a permanent "credential … unresolved" failure — retrying cannot conjure a token). A lookup that THROWS
 * (a slow or unreachable database, the vault) is not an absent credential: it is rethrown as the typed, message-less
 * `CredentialLookupUnavailableError`, which the adapter reads as a transient failure, so the delivery is parked for
 * the durable retry instead of being dead-lettered for good (review finding B2). Nothing the reader threw is kept —
 * not its message, not its cause — so nothing about the vault or the row can surface.
 */

import type { ConnectionsForDelivery } from "@platform/ad-platforms";
import { CredentialLookupUnavailableError, type CredentialResolverPort } from "@platform/tracking";

import { SERVER_PLATFORM_KEYS, type ServerPlatform } from "./ad-platform-destinations";

const CONNECTION_REF = new RegExp(`^conn://([^/]+)/(${SERVER_PLATFORM_KEYS.join("|")})$`);

export class ConnectionCredentialResolver implements CredentialResolverPort {
  constructor(
    private readonly deps: {
      readonly connections: Pick<ConnectionsForDelivery, "openSecret">;
      /** Everything that is not a `conn://` reference (the `vault://` secret provider). */
      readonly fallback: CredentialResolverPort;
    },
  ) {}

  async resolve(ref: string): Promise<string | null> {
    const match = CONNECTION_REF.exec(ref);
    if (match === null) return this.deps.fallback.resolve(ref);
    const tenantId = match[1];
    const platform = match[2] as ServerPlatform | undefined;
    if (tenantId === undefined || platform === undefined) return null;
    try {
      const secret = await this.deps.connections.openSecret(tenantId, platform);
      return secret === null || secret === "" ? null : secret;
    } catch {
      throw new CredentialLookupUnavailableError();
    }
  }
}

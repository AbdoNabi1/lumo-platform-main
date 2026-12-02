export interface AccessState {
  readonly locked: boolean;
  readonly accessVersion: number;
}

/** Ruling 2: a hung Runtime must not hang every page; past this the read throws (→ stale or 503). */
const ACCESS_TIMEOUT_MS = 2_000;
/** Same budget as the layout's own shell read (`lib/online-store.ts`). */
const PREVIEW_TIMEOUT_MS = 3_000;

/** What a read may hand over: keeps a background refresh running after the response (`event.waitUntil`). */
export interface AccessReadOptions {
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export type AccessReader = (shopId: string, options?: AccessReadOptions) => Promise<AccessState>;

/**
 * How long past `ttlMs` an old value may still be served at once while it is refreshed in the background.
 * A cap, not a setting: a merchant who locks the store, or rotates its password, must not stay
 * unenforced for minutes because the shop had little traffic.
 */
const MAX_SERVE_STALE_PAST_TTL_MS = 60_000;

/**
 * The middleware's own view of the lock (spec 1.12), one entry per shop id:
 *
 * - younger than `ttlMs` (15 s): served as it is;
 * - older, but no more than 60 s past `ttlMs` (and within `staleMs`): served AT ONCE and refreshed in
 *   the background (handed to `waitUntil` when the caller has one), so the visitor never waits for the
 *   Runtime on the click that happens to cross the 15 s line. A lock changed meanwhile shows up on the
 *   next request, once the refresh has landed; a refresh that fails changes nothing and is tried again;
 * - no entry (cold), or older than that: awaited, so the visitor gets the current state. If the Runtime
 *   cannot answer, the last known value stands for up to `staleMs` (5 min, as before this change was
 *   made); beyond that, or when cold, the failure is the caller's (→ 503, fail closed). A failure is
 *   never cached.
 *
 * At most one read per shop runs at a time; concurrent callers share it.
 */
export function createAccessReader(deps: {
  readonly fetchAccess: (shopId: string) => Promise<AccessState>;
  readonly now: () => number;
  readonly ttlMs: number;
  readonly staleMs: number;
  readonly maxEntries?: number;
}): AccessReader {
  const cache = new Map<string, { value: AccessState; fetchedAt: number }>();
  const running = new Map<string, Promise<AccessState>>();
  const maxEntries = deps.maxEntries ?? 5000;

  const store = (shopId: string, value: AccessState): void => {
    cache.delete(shopId); // re-insert, so the Map's order is the order of storing
    cache.set(shopId, { value, fetchedAt: deps.now() });
    if (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };

  const load = (shopId: string): Promise<AccessState> => {
    const shared = running.get(shopId);
    if (shared !== undefined) return shared;
    const started = (async () => {
      try {
        const value = await deps.fetchAccess(shopId);
        store(shopId, value);
        return value;
      } finally {
        running.delete(shopId);
      }
    })();
    running.set(shopId, started);
    return started;
  };

  return async (shopId, options) => {
    const hit = cache.get(shopId);
    if (hit !== undefined) {
      const age = deps.now() - hit.fetchedAt;
      if (age < deps.ttlMs) return hit.value;
      if (age <= Math.min(deps.staleMs, deps.ttlMs + MAX_SERVE_STALE_PAST_TTL_MS)) {
        const refresh = load(shopId).then(
          () => undefined,
          () => undefined, // the stale value stands; the next read tries again
        );
        try {
          options?.waitUntil?.(refresh);
        } catch {
          // A host without `waitUntil` support still has the refresh running; the read is unaffected.
        }
        return hit.value;
      }
      try {
        return await load(shopId);
      } catch (error) {
        // The Runtime cannot answer, so nothing newer exists to prefer: the last value stands.
        if (deps.now() - hit.fetchedAt <= deps.staleMs) return hit.value;
        throw error;
      }
    }
    return load(shopId);
  };
}

/** `GET /public/online-store/access`; throws on anything but a well-shaped 2xx (never guesses). */
export function fetchAccessFromRuntime(
  runtimeApiUrl: string,
  timeoutMs: number = ACCESS_TIMEOUT_MS,
): (shopId: string) => Promise<AccessState> {
  return async (shopId) => {
    const response = await fetch(`${runtimeApiUrl}/api/v1/public/online-store/access`, {
      headers: { "x-tenant-id": shopId },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`access read failed with ${response.status}`);
    const body = (await response.json()) as { locked?: unknown; accessVersion?: unknown } | null;
    const version = body?.accessVersion;
    if (
      typeof body?.locked !== "boolean" ||
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 0
    )
      throw new Error("access read: bad shape");
    return { locked: body.locked, accessVersion: version };
  };
}

/** What the Runtime said about a preview token. Only `valid` ever opens a locked store. */
export type PreviewCheck =
  | { readonly kind: "valid"; readonly expiresAtMs: number | null }
  | { readonly kind: "invalid" }
  | { readonly kind: "error" };

/**
 * Ruling 36: is this token a live preview of this shop? Only `200` with a body that says
 * `mode: "preview"` is `valid`: a proxy that drops the token header gets the LIVE shell with a 200,
 * which must not open a locked store, so that is `invalid`, like a 401. Any other status, a garbage
 * body, a throw or a timeout is `error`: it fails closed and is never cached.
 */
export function fetchPreviewValidity(
  runtimeApiUrl: string,
  timeoutMs: number = PREVIEW_TIMEOUT_MS,
): (shopId: string, token: string) => Promise<PreviewCheck> {
  return async (shopId, token) => {
    try {
      const response = await fetch(`${runtimeApiUrl}/api/v1/public/online-store`, {
        headers: { "x-tenant-id": shopId, "x-preview-token": token },
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401) return { kind: "invalid" };
      if (response.status !== 200) return { kind: "error" };
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null || Array.isArray(body))
        return { kind: "error" };
      const { mode, previewExpiresAt } = body as { mode?: unknown; previewExpiresAt?: unknown };
      if (mode !== "preview") return { kind: "invalid" };
      const expiresAtMs = typeof previewExpiresAt === "string" ? Date.parse(previewExpiresAt) : NaN;
      return { kind: "valid", expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null };
    } catch {
      return { kind: "error" };
    }
  };
}

/** The cache key for a token's answer: the shop and the token's SHA-256, never the token itself. */
export async function previewCacheKey(shopId: string, token: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return `${shopId}:${hex}`;
}

/**
 * Review M-3: a short memory of the Runtime's answers, so a flood of one token (valid or not) costs
 * one Runtime call per 30 s instead of one per request. A valid answer is kept for `validTtlMs`, but
 * never past the token's own expiry (and not at all when that is unknown); an invalid one for
 * `invalidTtlMs`; an error or timeout never. Keyed by `previewCacheKey`, bounded (LRU).
 */
export function createPreviewChecker(deps: {
  readonly check: (shopId: string, token: string) => Promise<PreviewCheck>;
  readonly now: () => number;
  readonly validTtlMs: number;
  readonly invalidTtlMs: number;
  readonly maxEntries: number;
}): (shopId: string, token: string) => Promise<boolean> {
  const cache = new Map<string, { valid: boolean; until: number }>();
  const remember = (key: string, valid: boolean, until: number) => {
    cache.delete(key);
    cache.set(key, { valid, until });
    if (cache.size > deps.maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };
  return async (shopId, token) => {
    const key = await previewCacheKey(shopId, token);
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      if (deps.now() < hit.until) {
        cache.set(key, hit); // most recently used
        return hit.valid;
      }
    }
    const answer = await deps.check(shopId, token);
    const now = deps.now();
    if (answer.kind === "invalid") remember(key, false, now + deps.invalidTtlMs);
    if (answer.kind === "valid" && answer.expiresAtMs !== null && answer.expiresAtMs > now)
      remember(key, true, Math.min(now + deps.validTtlMs, answer.expiresAtMs));
    return answer.kind === "valid";
  };
}

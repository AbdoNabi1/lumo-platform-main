/**
 * Phase A.34 (A.33 P1 #6) — every external fetch in this app (Hydra/Kratos/Admin API) had no
 * timeout at all: a hung backend hung the request's Suspense boundary indefinitely. Not a new HTTP
 * abstraction — a single `AbortController` wrapper around the platform `fetch`, same signature,
 * used in place of a bare `fetch(...)` call wherever this app talks to an external service.
 */
const DEFAULT_TIMEOUT_MS = 8_000;

export interface TimedJson {
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;
}

export async function fetchJsonWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<TimedJson> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DOMException("The operation timed out", "AbortError"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      timeout,
      (async () => {
        const response = await fetch(input, { ...init, signal: controller.signal });
        const text = await response.text();
        if (controller.signal.aborted)
          throw new DOMException("The operation timed out", "AbortError");
        let body: unknown = null;
        try {
          body = JSON.parse(text) as unknown;
        } catch {
          /* Empty or non-JSON body. */
        }
        return { status: response.status, ok: response.ok, body };
      })(),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

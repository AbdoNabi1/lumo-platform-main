/**
 * Wave 3b-1b-3 — the version of the returns UI. The API's plural read states it (`returnsUiVersion`); every returns
 * form posts it back, and an action refuses a form that does not carry it (an old tab) BEFORE any API call. This is
 * stale-page protection, not authorization. Client-safe: no server imports.
 */
export const RETURNS_UI_VERSION = "w3b1b3";
export const RETURNS_UI_VERSION_FIELD = "returnsUiVersion";

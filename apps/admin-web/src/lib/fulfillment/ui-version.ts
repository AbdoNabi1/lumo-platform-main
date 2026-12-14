/**
 * Wave 3b-1b-2 — the version of the fulfilment UI that submits a fulfilment write. Every create / mark-shipped /
 * lifecycle form (and the bulk "Fulfill" call) sends it; once the server's partial capability is on, an old
 * browser tab that does not send it is refused with a "reload the page" message BEFORE any mutation. This is
 * stale-UI protection, not authorization: the API's own capacity and ownership checks still judge every write.
 * Client-safe: no server imports.
 */
export const FULFILLMENT_UI_VERSION = "w3b1b2";
export const FULFILLMENT_UI_VERSION_FIELD = "fulfillmentUiVersion";

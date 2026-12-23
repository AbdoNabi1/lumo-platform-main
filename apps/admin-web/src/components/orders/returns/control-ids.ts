/** Ids of a card's controls, so another part of the card can point to them. Client-safe. */
export const inspectionControlId = (returnId: string, lineRef: string) =>
  `inspect-${returnId}-${lineRef}`;

export const receiveControlId = (returnId: string) => `receive-${returnId}`;

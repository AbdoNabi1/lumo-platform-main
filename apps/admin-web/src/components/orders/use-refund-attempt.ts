"use client";

import { useRef } from "react";
import type { RefundActionState } from "@/lib/orders/refund-state";
import {
  beginPending,
  discardPending,
  intentFingerprint,
  readPending,
  settlePending,
  tabStorage,
  type PendingScope,
} from "@/lib/returns/pending-operation";
import type { ReturnIdentity } from "./returns/operation-types";

/** One press: the id to send, and what its answer does to it. */
interface RefundAttempt {
  readonly id: string;
  /** The same refund was pressed before and its end was never known. */
  readonly reused: boolean;
  settle(answer: RefundActionState): void;
}

type AttemptOperation = "order-refund" | "order-cancel";

function attemptScope(
  orderId: string,
  { tenantId, principalId }: ReturnIdentity,
  operation: AttemptOperation = "order-refund",
): PendingScope | null {
  if (!tenantId || !principalId) return null;
  return {
    tenantId,
    principalId,
    orderId,
    returnId: null,
    operation,
    lineRef: null,
  };
}

/**
 * Drops this tab's saved attempt once the payment's unconfirmed refund is settled. That refund was the saved attempt, or
 * it kept the saved one from ever starting; either way the next refund is a new one.
 */
export async function forgetRefundAttempt(
  orderId: string,
  identity: ReturnIdentity,
): Promise<void> {
  const scope = attemptScope(orderId, identity);
  if (scope === null) return;
  const storage = tabStorage();
  const read = await readPending(storage, scope);
  if (read.status === "found" || read.status === "invalid") {
    discardPending(storage, scope, read.observed);
  }
}

/**
 * Wave 3b-2a — the id of "this refund of this order". It is saved in the tab BEFORE anything is sent, for this shop,
 * staff member, order and content, and dropped only when the answer says the attempt is over.
 *
 * `content` is what makes two presses the same refund. The whole-balance dialog passes the balance it showed. The
 * refund page passes what was chosen and NOT the balance: after a lost answer that had in fact been paid the balance has
 * moved, and pressing again must still be the same refund, never a second one.
 *
 * Where nothing can be saved (the browser refuses, no account, an unreadable record) the refund is not blocked: the id
 * lives as long as the page does. After a reload it is then a new one, and the API still refuses it while an earlier
 * refund of that payment is not confirmed.
 *
 * Wave 3b-3: cancelling an order keeps its attempt here too (`operation`), apart from the refunds' own.
 */
export function useRefundAttempt({
  orderId,
  identity: { tenantId, principalId },
  operation = "order-refund",
}: {
  readonly orderId: string;
  readonly identity: ReturnIdentity;
  readonly operation?: AttemptOperation;
}): { begin(content: unknown): Promise<RefundAttempt> } {
  /** The id that could not be saved, for the refund it was made for. */
  const unsaved = useRef<{ readonly intent: string; readonly id: string } | null>(null);

  return {
    async begin(content) {
      const storage = tabStorage();
      const intent = [operation, orderId, content ?? null];
      const scope = attemptScope(orderId, { tenantId, principalId }, operation);
      if (scope !== null) {
        const begun = await beginPending(storage, scope, await intentFingerprint(intent));
        if (begun.status === "ready") {
          return {
            id: begun.key,
            reused: begun.reused,
            settle: (answer) => void settlePending(storage, scope, begun, answer),
          };
        }
      }
      const name = JSON.stringify([tenantId, principalId, ...intent]);
      const reused = unsaved.current?.intent === name;
      if (unsaved.current?.intent !== name) {
        unsaved.current = { intent: name, id: globalThis.crypto.randomUUID() };
      }
      const { id } = unsaved.current;
      return {
        id,
        reused,
        settle: (answer) => {
          const over =
            answer.status === "success" ||
            (answer.status === "error" && answer.pending === "clear");
          if (over && unsaved.current?.id === id) unsaved.current = null;
        },
      };
    },
  };
}

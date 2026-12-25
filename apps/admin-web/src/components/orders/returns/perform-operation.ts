"use client";

import { startTransition } from "react";
import type { ReturnActionState } from "@/lib/returns/action-state";
import { answerMessage } from "@/lib/returns/open-attempt";
import { PAGE_PRINCIPAL_FIELD, PAGE_TENANT_FIELD } from "@/lib/returns/page-account";
import {
  beginPending,
  isSoleDenial,
  PENDING_REUSED_FIELD,
  readPending,
  settlePending,
  tabStorage,
  type ObservedRecord,
  type PendingAttempt,
  type PendingRead,
  type PendingScope,
} from "@/lib/returns/pending-operation";
import { RETURNS_UI_VERSION, RETURNS_UI_VERSION_FIELD } from "@/lib/returns/ui-version";
import type { OperationNotice, ReturnIntent, ReturnOperationOptions } from "./operation-types";
import { holdsKey, keepDenial, unsettledOf, type CleanupHold, type Unsettled } from "./unsettled";

/** Wave 3b-1b-3 — ONE submit of an operation, from the fingerprint to what the slot and the screen keep of it. */

/** What is true NOW, for a submit that is still on its way out. */
export interface LiveFacts {
  allowed: boolean;
  version: number | null;
  stillOffered: ReturnOperationOptions["stillOffered"];
  permits: ReturnOperationOptions["permits"];
  mounted: boolean;
}

/** What one submit reads of the screen it started on, and what it may tell it. */
export interface OperationScreen {
  /** As they were at the press. */
  readonly options: ReturnOperationOptions;
  readonly live: { readonly current: LiveFacts };
  /** Takes the slot into the screen; only a read that succeeded changes anything. */
  readonly reconcile: (at: PendingScope) => Promise<PendingRead | null>;
  readonly refresh: () => void;
  /** The same after an answer that never came, when the connection itself may be down. */
  readonly refreshAfterLoss: () => void;
  readonly failed: (text: string) => void;
  readonly setNotice: (notice: OperationNotice) => void;
  readonly setProblem: (text: string) => void;
  readonly setUnsettled: (
    next: Unsettled | null | ((before: Unsettled | null) => Unsettled | null),
  ) => void;
  /** What was known of a denial at the press. */
  readonly denial: Unsettled["denial"];
  readonly setHold: (hold: CleanupHold | null) => void;
  /** The answer was final: said before the lock is given back. */
  readonly finish: () => void;
}

type HeldAttempt = PendingAttempt & { readonly fingerprint: string };

export async function performOperation(
  screen: OperationScreen,
  at: PendingScope,
  intent: ReturnIntent,
  only: ObservedRecord | null,
): Promise<void> {
  const { options, live, reconcile, failed, setNotice, setProblem, setUnsettled } = screen;
  const { orderId, returnId, version, t } = options;

  /** What an answer that never arrived is called; some intents must say more than "not confirmed". */
  const lost = options.lostText?.(intent) ?? null;
  const unknownAnswer = () =>
    ({
      status: "error",
      message: lost ?? t.returnGuard.unknownResult,
      fieldErrors: {},
      kind: lost === null ? "unknown" : "check_payments",
      sent: true,
      pending: "keep",
    }) as const;
  /** The action threw or its answer was dropped: nothing is known of what it did. */
  let vanished = false;
  /** Reads the page again after such a loss, where there was something particular to say. It sends nothing. */
  const readAgain = () => {
    if (lost !== null) screen.refreshAfterLoss();
  };

  const call = (data: FormData) =>
    new Promise<ReturnActionState>((resolve) => {
      startTransition(async () => {
        try {
          resolve(await options.action({ status: "idle" }, data));
        } catch {
          // a thrown or lost response may still have been carried out
          vanished = true;
          resolve(unknownAnswer());
        }
      });
    });

  const accept = intent.accept;
  /** The stored accept taken up again: built from the record alone, so the version and the offer are not judged. */
  const exact = only !== null && accept !== undefined;

  const heldAttempt = (held: HeldAttempt, denial: Unsettled["denial"] = null): Unsettled => ({
    observed: {
      kind: "record",
      key: held.key,
      starts: held.start,
      fingerprint: held.fingerprint,
    },
    denial,
    version: accept?.expectedVersion ?? version,
    accept: accept ?? null,
  });

  // what a failure means depends on how far this got: nothing left, possibly sent, or already proven
  let phase: "before" | "sent" | "proven" = "before";
  let held: HeldAttempt | null = null;
  let final: CleanupHold["why"] | null = null;
  /** Puts a taken-up record back as it was. */
  let untake: (() => void) | null = null;
  const storage = tabStorage();
  const stale = () =>
    !live.current.mounted ||
    !live.current.allowed ||
    live.current.permits?.(intent) === false ||
    (!exact && live.current.version !== version);
  /** A replay is answered whatever is left; anything else must still be on offer. */
  const withdrawn = (reuse: boolean) => !reuse && live.current.stillOffered?.(intent) === false;
  /** A hold that sends nothing: a fresh one is given back, and the slot is read again as it now is. */
  const giveBack = async () => {
    if (held === null) return;
    settlePending(storage, at, held, { ...unknownAnswer(), sent: false });
    if (live.current.mounted) await reconcile(at);
  };
  /** Nothing leaves; said only to a screen that is still there. */
  const abandon = async () => {
    await giveBack();
    if (live.current.mounted) failed(t.returnOps.factsChanged);
  };
  try {
    const fingerprint = await intent.fingerprint();
    if (stale() || withdrawn(only !== null)) return abandon();
    const begun = await beginPending(storage, at, fingerprint, accept, undefined, {
      // a press that saw nothing takes nothing over: what has since arrived is shown first. A create takes up its own
      // attempt under the same key, and no other or unreadable one (see the two owners of one create)
      ...(only === null ? { empty: at.operation !== "create" } : { only }),
      ...(version === null ? {} : { expectedVersion: version }),
      onReuse: (undo) => (untake = undo),
    });
    if (begun.status === "unavailable") return failed(t.returnOps.storage);
    if (begun.status === "moved") {
      const now = await reconcile(at);
      return failed(
        now?.status === "none" ? t.returnOps.settledElsewhere : t.returnOps.movedNotSent,
      );
    }
    if (begun.status === "mismatch") {
      const found = unsettledOf({ status: "found", record: begun.record });
      setUnsettled((before) => keepDenial(before, found));
      const denied = begun.record.denied === true || screen.denial !== null;
      return failed(denied ? t.returnOps.mismatchDenied : t.returnOps.mismatch);
    }
    if (begun.status === "invalid") {
      setUnsettled(unsettledOf(begun));
      return failed(t.returnOps.unreadable);
    }
    held = { ...begun, fingerprint: fingerprint! };
    if (stale() || withdrawn(held.reused)) return abandon();

    const data = new FormData();
    data.set(RETURNS_UI_VERSION_FIELD, RETURNS_UI_VERSION);
    data.set("orderId", orderId);
    data.set(PAGE_TENANT_FIELD, at.tenantId);
    data.set(PAGE_PRINCIPAL_FIELD, at.principalId);
    if (returnId !== null) data.set("returnId", returnId);
    for (const [name, value] of intent.fields) data.append(name, value);
    data.set("idempotencyKey", held.key);
    data.set(PENDING_REUSED_FIELD, String(held.reused));

    phase = "sent";
    const answer = await call(data);
    if (answer.status === "success") final = "success";
    else if (answer.status === "error" && answer.pending === "clear") final = "decided";
    if (answer.status === "success") {
      phase = "proven";
      setNotice({
        tone: "success",
        text: options.successText(answer.result, intent),
        state: answer,
      });
    }
    const settled = settlePending(storage, at, held, answer);
    // refused for the account: nothing was sent, so the saved attempt is left as it was before this press
    if (answer.status === "error" && answer.notThisAccount) (untake as (() => void) | null)?.();
    const read = await readPending(storage, at);
    if (settled.status === "unavailable" || read.status === "unavailable")
      setProblem(t.returnOps.storageAfter);

    if (final !== null) {
      // final: nothing is offered again for this key; while the slot may still hold it, nothing is started
      const left = read.status === "unavailable" ? undefined : unsettledOf(read);
      const mayHold =
        left === undefined
          ? settled.status !== "cleared"
          : left !== null && holdsKey(left, held.key);
      screen.setHold(mayHold ? { key: held.key, why: final } : null);
      setUnsettled(!mayHold && left ? left : null);
    }
    if (answer.status === "success") {
      options.onSuccess?.();
      screen.refresh();
      return;
    }
    if (answer.status !== "error") return;
    // an unreadable storage after a send: the key this submit holds is still the unsettled one
    if (final === null) {
      const denial = settled.marked
        ? "denied"
        : isSoleDenial(held, answer) && settled.status === "unavailable"
          ? "unchecked"
          : null;
      setUnsettled(
        read.status === "unavailable"
          ? heldAttempt(held, denial)
          : keepDenial(heldAttempt(held, denial), unsettledOf(read)),
      );
    }
    setNotice({
      tone: "error",
      text: answerMessage(options.operation, answer, settled, t.returnGuard),
      state: answer,
    });
    if (vanished) readAgain();
  } catch {
    if (phase === "before") {
      // a slot taken for a request that never left is given back
      await giveBack();
      failed(t.returnOps.notSent);
    } else if (final === null) {
      setUnsettled(held === null ? null : heldAttempt(held));
      const state = unknownAnswer();
      setNotice({ tone: "error", text: state.message, state });
      readAgain();
    } else {
      // the answer was final and something failed after it: the key may still be there
      screen.setHold(held === null ? null : { key: held.key, why: final });
      setUnsettled(null);
      setProblem(t.returnOps.storageAfter);
    }
  } finally {
    if (final !== null) screen.finish();
  }
}

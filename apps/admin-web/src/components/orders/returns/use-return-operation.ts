"use client";

import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ReturnActionState } from "@/lib/returns/action-state";
import { answerMessage } from "@/lib/returns/open-attempt";
import {
  beginPending,
  clearProven,
  discardPending,
  PENDING_REUSED_FIELD,
  readPending,
  settlePending,
  tabStorage,
  type ObservedRecord,
  type PendingAttempt,
  type PendingScope,
} from "@/lib/returns/pending-operation";
import { RETURNS_UI_VERSION, RETURNS_UI_VERSION_FIELD } from "@/lib/returns/ui-version";
import type { OperationNotice, ReturnIntent, ReturnOperationOptions } from "./operation-types";
import { driftOf, holdsKey, unsettledOf, type Unsettled } from "./unsettled";

export type {
  OperationNotice,
  ReturnAction,
  ReturnIdentity,
  ReturnIntent,
  ReturnOperationOptions,
} from "./operation-types";

/**
 * Wave 3b-1b-3 — the ONE client owner of a return operation: restore, a synchronous lock, the pending record, the
 * FormData, the call, the settlement, what staff are told, and the explicit discard. No form talks to the pending
 * storage itself, and nothing is ever resent without a press.
 *
 * While the slot holds an unsettled attempt there is one way to send: the form itself, reuse-only. It takes that exact
 * record up again with what was entered this time, or it sends nothing.
 */

type HeldAttempt = PendingAttempt & { readonly fingerprint: string };

export function useReturnOperation(options: ReturnOperationOptions) {
  const { operation, identity, orderId, returnId, version, allowed, t } = options;
  const lineRef = options.lineRef ?? null;
  const { tenantId, principalId } = identity;
  // never a shared bucket for a missing tenant or principal
  const scope = useMemo<PendingScope | null>(
    () =>
      tenantId && principalId
        ? { tenantId, principalId, orderId, returnId, operation, lineRef }
        : null,
    [tenantId, principalId, orderId, returnId, operation, lineRef],
  );

  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [restored, setRestored] = useState(false);
  const [unusable, setUnusable] = useState(false);
  const [notice, setNotice] = useState<OperationNotice | null>(null);
  /** What the storage could not do, said apart from the result of the request. */
  const [problem, setProblem] = useState<string | null>(null);
  const [unsettled, setUnsettled] = useState<Unsettled | null>(null);
  const [discarding, setDiscarding] = useState<{ readonly changed: boolean } | null>(null);
  /** What the dialog was last opened on; it outlives the close, so the text cannot change as the dialog leaves. */
  const [discardOfDenial, setDiscardOfDenial] = useState(false);
  /** The key of a proven success whose record is still in the slot: nothing is started until it is cleared. */
  const [proven, setProven] = useState<string | null>(null);
  const lock = useRef(false);
  /** Open from the press on Start over / Forget until the dialog is gone. */
  const dialogOpen = useRef(false);
  /** A later open or a Cancel makes an earlier read's answer void. */
  const generation = useRef(0);
  /** The slot's text behind the discard dialog. It stays here: never rendered, logged or put in state. */
  const shown = useRef<string | null>(null);
  /** What is true NOW, for a submit that is still on its way out: its own closure holds what was true at the press. */
  const live = useRef({ allowed, version, stillOffered: options.stillOffered, mounted: false });

  useLayoutEffect(() => {
    live.current.allowed = allowed;
    live.current.version = version;
    live.current.stillOffered = options.stillOffered;
  });
  useLayoutEffect(() => {
    const facts = live.current;
    facts.mounted = true;
    return () => {
      facts.mounted = false;
    };
  }, []);

  // Restore before anything is enabled. A restore that was overtaken (another slot, or a submit) is ignored.
  useEffect(() => {
    if (scope === null) return;
    let obsolete = false;
    void readPending(tabStorage(), scope).then((read) => {
      if (obsolete || lock.current) return;
      if (read.status === "unavailable") setUnusable(true);
      else setUnsettled(unsettledOf(read));
      setRestored(true);
    });
    return () => {
      obsolete = true;
    };
  }, [scope]);

  const invalid = unsettled?.observed.kind === "invalid";
  const drift = driftOf(unsettled, version);
  /** The attempt on screen can be taken up again by pressing the form's own button. */
  const recovering = unsettled !== null && !invalid && drift === null;

  const failed = (text: string) => setNotice({ tone: "error", text, state: { status: "idle" } });

  const unknownAnswer = () =>
    ({
      status: "error",
      message: t.returnGuard.unknownResult,
      fieldErrors: {},
      kind: "unknown",
      sent: true,
      pending: "keep",
    }) as const;

  const call = (data: FormData) =>
    new Promise<ReturnActionState>((resolve) => {
      startTransition(async () => {
        try {
          resolve(await options.action({ status: "idle" }, data));
        } catch {
          // a thrown or lost response may still have been carried out
          resolve(unknownAnswer());
        }
      });
    });

  const heldAttempt = (held: HeldAttempt): Unsettled => ({
    observed: {
      kind: "record",
      key: held.key,
      starts: held.start,
      fingerprint: held.fingerprint,
    },
    denied: false,
    version,
  });

  /**
   * The one way the slot is taken into the screen after the first restore. Only a read that succeeded may change what
   * is known, or end recovery: an unreadable slot keeps the previous observation and is said. `null`: overtaken.
   */
  const reconcile = async (at: PendingScope, current: () => boolean = () => true) => {
    const read = await readPending(tabStorage(), at);
    if (!current()) return null;
    if (read.status === "unavailable") setProblem(t.returnOps.storage);
    else {
      setProblem(null);
      setUnsettled(unsettledOf(read));
    }
    return read;
  };

  const perform = async (
    at: PendingScope,
    intent: ReturnIntent,
    only: ObservedRecord | null,
  ): Promise<void> => {
    // what a failure means depends on how far this got: nothing left, possibly sent, or already proven
    let phase: "before" | "sent" | "proven" = "before";
    let held: HeldAttempt | null = null;
    const storage = tabStorage();
    const stale = () =>
      !live.current.mounted || !live.current.allowed || live.current.version !== version;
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
      const begun = await beginPending(storage, at, fingerprint, undefined, undefined, {
        ...(only === null ? {} : { only }),
        ...(version === null ? {} : { expectedVersion: version }),
      });
      if (begun.status === "unavailable") return failed(t.returnOps.storage);
      if (begun.status === "moved") {
        const now = await reconcile(at);
        return failed(
          now?.status === "none" ? t.returnOps.settledElsewhere : t.returnOps.movedNotSent,
        );
      }
      if (begun.status === "mismatch") {
        setUnsettled(unsettledOf({ status: "found", record: begun.record }));
        return failed(begun.record.denied ? t.returnOps.mismatchDenied : t.returnOps.mismatch);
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
      if (returnId !== null) data.set("returnId", returnId);
      for (const [name, value] of intent.fields) data.append(name, value);
      data.set("idempotencyKey", held.key);
      data.set(PENDING_REUSED_FIELD, String(held.reused));

      phase = "sent";
      const answer = await call(data);
      if (answer.status === "success") {
        phase = "proven";
        setNotice({
          tone: "success",
          text: options.successText(answer.result, intent),
          state: answer,
        });
      }
      const settled = settlePending(storage, at, held, answer);
      const read = await readPending(storage, at);
      if (settled.status === "unavailable" || read.status === "unavailable")
        setProblem(t.returnOps.storageAfter);

      if (answer.status === "success") {
        // proven: nothing is offered again for this key; while the slot may still hold it, nothing is started
        const left = read.status === "unavailable" ? undefined : unsettledOf(read);
        const stillHeld =
          left === undefined
            ? settled.status !== "cleared"
            : left !== null && holdsKey(left, held.key);
        setProven(stillHeld ? held.key : null);
        setUnsettled(!stillHeld && left ? left : null);
        options.onSuccess?.();
        router.refresh();
        return;
      }
      if (answer.status !== "error") return;
      // an unreadable storage after a send: the key this submit holds is still the unsettled one
      if (read.status !== "unavailable") setUnsettled(unsettledOf(read));
      else setUnsettled(answer.pending === "clear" ? null : heldAttempt(held));
      setNotice({
        tone: "error",
        text: answerMessage(at.operation, answer, settled, t.returnGuard),
        state: answer,
      });
    } catch {
      if (phase === "before") {
        // a slot taken for a request that never left is given back
        await giveBack();
        failed(t.returnOps.notSent);
      } else if (phase === "sent") {
        setUnsettled(held === null ? null : heldAttempt(held));
        setNotice({ tone: "error", text: t.returnGuard.unknownResult, state: unknownAnswer() });
      } else {
        setProblem(t.returnOps.storageAfter);
      }
    }
  };

  /** The form's submit: a new attempt, or the unsettled one again. */
  const submit = (intent: ReturnIntent) => {
    if (scope === null || !allowed || lock.current || dialogOpen.current || proven !== null) return;
    const observed = unsettled?.observed ?? null;
    if (observed?.kind === "invalid" || drift !== null) return;
    lock.current = true;
    setBusy(true);
    setNotice(null);
    setProblem(null);
    void perform(scope, intent, observed).finally(() => {
      lock.current = false;
      setBusy(false);
    });
  };

  const closeDiscard = () => {
    generation.current += 1;
    shown.current = null;
    dialogOpen.current = false;
    setDiscarding(null);
  };

  /** Shows what is in the slot now in the discard dialog, or closes it when there is nothing to give up. */
  const showSlot = async (changed: boolean) => {
    if (scope === null) return;
    const mine = ++generation.current;
    shown.current = null;
    const now = await reconcile(scope, () => mine === generation.current);
    if (now === null) return;
    if (now.status === "unavailable") return closeDiscard();
    if (now.status === "none") {
      closeDiscard();
      return failed(t.returnOps.settledElsewhere);
    }
    shown.current = now.observed;
    setDiscardOfDenial(unsettledOf(now)?.denied === true);
    setDiscarding({ changed });
  };

  return {
    busy,
    notice,
    problem,
    unsettled,
    drift,
    recovering,
    discarding,
    provenHeld: proven !== null,
    discardOfDenial,
    /** Why nothing can be started here, when it is not about the return's own state. */
    blocked: unusable ? t.returnOps.storage : null,
    ready:
      allowed &&
      scope !== null &&
      restored &&
      !unusable &&
      !busy &&
      proven === null &&
      (unsettled === null || recovering),
    /** Something a person still has to see or settle: its owner stays on screen whatever else changes. */
    outstanding:
      busy ||
      notice !== null ||
      problem !== null ||
      unsettled !== null ||
      discarding !== null ||
      proven !== null,
    submit,
    /** Reads the page and the slot again; for a proven key, removes that record. Sends nothing. */
    check: () => {
      router.refresh();
      if (scope === null) return;
      if (proven !== null) {
        if (clearProven(tabStorage(), scope, proven).status === "unavailable")
          return setProblem(t.returnOps.storage);
        setProven(null);
      }
      void reconcile(scope, () => !lock.current);
    },
    dismiss: () => {
      setNotice(null);
      setProblem(null);
    },
    openDiscard: async () => {
      if (lock.current || dialogOpen.current) return;
      dialogOpen.current = true;
      await showSlot(false);
    },
    cancelDiscard: closeDiscard,
    /** Gives the key up only if the slot still holds exactly what the dialog was opened on. */
    confirmDiscard: (): boolean => {
      const seen = shown.current;
      if (scope === null || seen === null) return false;
      const result = discardPending(tabStorage(), scope, seen).status;
      if (result === "kept") {
        setDiscarding({ changed: true });
        void showSlot(true);
        return false;
      }
      closeDiscard();
      if (result === "unavailable") {
        setProblem(t.returnOps.storage);
        return false;
      }
      setUnsettled(null);
      setProblem(null);
      if (result === "gone") {
        failed(t.returnOps.settledElsewhere);
        return false;
      }
      setNotice(null);
      return true;
    },
  };
}

export type ReturnOperationHandle = ReturnType<typeof useReturnOperation>;

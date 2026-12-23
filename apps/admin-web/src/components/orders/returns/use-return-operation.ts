"use client";

import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ReturnActionResult, ReturnActionState } from "@/lib/returns/action-state";
import { answerMessage } from "@/lib/returns/open-attempt";
import {
  beginPending,
  discardPending,
  PENDING_REUSED_FIELD,
  readPending,
  settlePending,
  tabStorage,
  type ObservedRecord,
  type ObservedSlot,
  type PendingAttempt,
  type PendingScope,
  type ReturnOperation,
} from "@/lib/returns/pending-operation";
import { RETURNS_UI_VERSION, RETURNS_UI_VERSION_FIELD } from "@/lib/returns/ui-version";
import type { Dictionary } from "@/messages/en";
import { driftOf, holdsKey, unsettledOf, type Unsettled } from "./unsettled";

/**
 * Wave 3b-1b-3 — the ONE client owner of a return operation: restore, a synchronous lock, the pending record, the
 * FormData, the call, the settlement, what staff are told, and the explicit discard. No form talks to the pending
 * storage itself, and nothing is ever resent without a press.
 *
 * While the slot holds an unsettled attempt there is one way to send: the form itself, reuse-only. It takes that exact
 * record up again with what was entered this time, or it sends nothing.
 */

/** Both from the server's session; either one missing turns every operation off. */
export interface ReturnIdentity {
  readonly tenantId: string | null;
  readonly principalId: string | null;
}

export interface ReturnIntent {
  /** Everything posted besides the UI version, the order, the return and the key. */
  readonly fields: readonly (readonly [string, string])[];
  readonly fingerprint: () => Promise<string | null>;
}

export type ReturnAction = (
  previous: ReturnActionState,
  formData: FormData,
) => Promise<ReturnActionState>;

export interface OperationNotice {
  readonly tone: "success" | "error";
  readonly text: string;
  readonly state: ReturnActionState;
}

export interface ReturnOperationOptions {
  readonly operation: ReturnOperation;
  readonly identity: ReturnIdentity;
  readonly orderId: string;
  readonly returnId: string | null;
  readonly lineRef?: string | null;
  readonly action: ReturnAction;
  readonly t: Dictionary;
  readonly successText: (result: ReturnActionResult | undefined, intent: ReturnIntent) => string;
  readonly onSuccess?: () => void;
  /** The return version on screen, for an operation on a return; `null` for a create. */
  readonly version: number | null;
  /**
   * The role may, and a successful current read still has what this acts on. It gates every start and resend; checking
   * and discarding stay open without it.
   */
  readonly allowed: boolean;
}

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
  const lock = useRef(false);
  /** Open from the press on Start over / Forget until the dialog is gone. */
  const dialogOpen = useRef(false);
  /** A later open or a Cancel makes an earlier read's answer void. */
  const generation = useRef(0);
  const shown = useRef<ObservedSlot | null>(null);
  /** What is true NOW, for a submit that is still on its way out: its own closure holds what was true at the press. */
  const live = useRef({ allowed, version, mounted: false });

  useLayoutEffect(() => {
    live.current.allowed = allowed;
    live.current.version = version;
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
    /** Nothing leaves; said only to a screen that is still there. */
    const abandon = () => {
      if (held !== null) settlePending(storage, at, held, { ...unknownAnswer(), sent: false });
      if (live.current.mounted) failed(t.returnOps.factsChanged);
    };
    try {
      const fingerprint = await intent.fingerprint();
      if (stale()) return abandon();
      const begun = await beginPending(storage, at, fingerprint, undefined, undefined, {
        ...(only === null ? {} : { only }),
        ...(version === null ? {} : { expectedVersion: version }),
      });
      if (begun.status === "unavailable") return failed(t.returnOps.storage);
      if (begun.status === "moved") {
        const now = unsettledOf(await readPending(storage, at));
        setUnsettled(now);
        return failed(now === null ? t.returnOps.settledElsewhere : t.returnOps.movedNotSent);
      }
      if (begun.status === "mismatch") {
        setUnsettled(unsettledOf({ status: "found", record: begun.record }));
        return failed(t.returnOps.mismatch);
      }
      if (begun.status === "invalid") {
        setUnsettled(unsettledOf(begun));
        return failed(t.returnOps.unreadable);
      }
      held = { ...begun, fingerprint: fingerprint! };
      if (stale()) return abandon();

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
        // proven: nothing is offered again for this key, whatever is left in the slot
        const left = unsettledOf(read);
        setUnsettled(left !== null && !holdsKey(left, held.key) ? left : null);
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
        if (held !== null) settlePending(storage, at, held, { ...unknownAnswer(), sent: false });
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
    if (scope === null || !allowed || lock.current || dialogOpen.current) return;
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

  /** The slot now; `undefined` when it cannot be read, which is not the same as nothing saved. */
  const read = async (): Promise<Unsettled | null | undefined> => {
    if (scope === null) return undefined;
    const now = await readPending(tabStorage(), scope);
    if (now.status !== "unavailable") {
      setProblem(null);
      return unsettledOf(now);
    }
    setProblem(t.returnOps.storage);
    return undefined;
  };

  const closeDiscard = () => {
    generation.current += 1;
    shown.current = null;
    dialogOpen.current = false;
    setDiscarding(null);
  };

  /** Shows what is in the slot now in the discard dialog, or closes it when there is nothing to give up. */
  const showSlot = async (changed: boolean) => {
    const mine = ++generation.current;
    shown.current = null;
    const now = await read();
    if (mine !== generation.current) return;
    if (now === undefined) return closeDiscard();
    setUnsettled(now);
    if (now === null) {
      closeDiscard();
      return failed(t.returnOps.settledElsewhere);
    }
    shown.current = now.observed;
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
    /** Why nothing can be started here, when it is not about the return's own state. */
    blocked: unusable ? t.returnOps.storage : null,
    ready:
      allowed &&
      scope !== null &&
      restored &&
      !unusable &&
      !busy &&
      (unsettled === null || recovering),
    /** Something a person still has to see or settle: its owner stays on screen whatever else changes. */
    outstanding:
      busy || notice !== null || problem !== null || unsettled !== null || discarding !== null,
    submit,
    check: () => {
      router.refresh();
      void read().then((now) => {
        if (now !== undefined) setUnsettled(now);
      });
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

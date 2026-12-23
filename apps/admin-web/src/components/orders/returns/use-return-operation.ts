"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  clearProven,
  readPending,
  tabStorage,
  type PendingScope,
} from "@/lib/returns/pending-operation";
import { whenReachable } from "@/lib/when-reachable";
import { acceptIntent } from "./accept-intent";
import type { OperationNotice, ReturnIntent, ReturnOperationOptions } from "./operation-types";
import { performOperation, type LiveFacts } from "./perform-operation";
import {
  driftOf,
  holdsKey,
  keepDenial,
  unsettledOf,
  type CleanupHold,
  type Unsettled,
} from "./unsettled";
import { useDiscard } from "./use-discard";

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
 * storage itself, and nothing is ever resent without a press. One submit is `performOperation`; the discard is
 * `useDiscard`.
 *
 * While the slot holds an unsettled attempt there is one way to send: the form itself, reuse-only. It takes that exact
 * record up again with what was entered this time, or it sends nothing.
 */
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

  /** A one-way operation that had its final answer; the ref refuses at once, the state redraws. */
  const scopeKey = scope === null ? null : JSON.stringify(scope);
  const done = useRef<string | null>(null);
  const [finishedFor, setFinishedFor] = useState<string | null>(null);
  const finished = finishedFor !== null && finishedFor === scopeKey;
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [restored, setRestored] = useState(false);
  const [unusable, setUnusable] = useState(false);
  const [notice, setNotice] = useState<OperationNotice | null>(null);
  /** What the storage could not do, said apart from the result of the request. */
  const [problem, setProblem] = useState<string | null>(null);
  const [unsettled, setUnsettled] = useState<Unsettled | null>(null);
  /** A final answer whose key may still be in the slot: only cleaning it up is offered. */
  const [hold, setHold] = useState<CleanupHold | null>(null);
  const lock = useRef(false);
  /** A submit, a check and the discard dialog each count: a read they overtook changes nothing. */
  const epoch = useRef(0);
  /** What is true NOW, for a submit that is still on its way out: its own closure holds what was true at the press. */
  const live = useRef<LiveFacts>({
    allowed,
    version,
    stillOffered: options.stillOffered,
    permits: options.permits,
    mounted: false,
  });

  useLayoutEffect(() => {
    live.current.allowed = allowed;
    live.current.version = version;
    live.current.stillOffered = options.stillOffered;
    live.current.permits = options.permits;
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

  /**
   * The one way the slot is taken into the screen after the first restore. Only a read that succeeded may change what
   * is known, end recovery or release a hold, and it does both in one update: an unreadable slot keeps what was known
   * and is said. `null`: overtaken.
   */
  const reconcile = async (
    at: PendingScope,
    current: () => boolean = () => true,
    holding: CleanupHold | null = null,
  ) => {
    const read = await readPending(tabStorage(), at);
    if (!current()) return null;
    if (read.status === "unavailable") {
      setProblem(holding === null ? t.returnOps.storage : t.returnOps.storageAfter);
      return read;
    }
    const now = unsettledOf(read);
    if (holding !== null && now !== null && holdsKey(now, holding.key)) {
      setProblem(t.returnOps.storageAfter);
      return read;
    }
    setProblem(null);
    setHold(null);
    setUnsettled((before) => keepDenial(before, now));
    return read;
  };

  const discard = useDiscard({
    scope,
    t,
    unsettled,
    lock,
    epoch,
    reconcile,
    failed,
    setUnsettled,
    setProblem,
    dismissNotice: () => setNotice(null),
  });
  const { discarding, discardOfDenial, dialogOpen } = discard;

  /** The form's submit: a new attempt, or the unsettled one again. */
  const submit = (intent: ReturnIntent) => {
    if (scope === null || !allowed || lock.current || dialogOpen.current || hold !== null) return;
    if (done.current === scopeKey) return;
    const observed = unsettled?.observed ?? null;
    if (observed?.kind === "invalid" || drift !== null) return;
    lock.current = true;
    epoch.current += 1;
    setBusy(true);
    setNotice(null);
    setProblem(null);
    const screen = {
      options,
      live,
      reconcile,
      refresh: () => router.refresh(),
      refreshAfterLoss: () => void whenReachable(() => router.refresh()),
      failed,
      setNotice,
      setProblem,
      setUnsettled,
      denial: unsettled?.denial ?? null,
      setHold,
      finish: () => {
        if (!options.once) return;
        done.current = scopeKey;
        setFinishedFor(scopeKey);
      },
    };
    void performOperation(screen, scope, intent, observed).finally(() => {
      lock.current = false;
      setBusy(false);
    });
  };

  return {
    busy,
    notice,
    problem,
    unsettled,
    drift,
    recovering,
    discarding,
    hold: hold?.why ?? null,
    /** A one-way operation is over: results, Check and discard still work. */
    finished,
    discardOfDenial,
    /** Why nothing can be started here, when it is not about the return's own state. */
    blocked: unusable ? t.returnOps.storage : null,
    ready:
      allowed &&
      scope !== null &&
      restored &&
      !unusable &&
      !busy &&
      !finished &&
      hold === null &&
      (unsettled === null || recovering),
    /** Something a person still has to see or settle: its owner stays on screen whatever else changes. */
    outstanding:
      busy ||
      notice !== null ||
      problem !== null ||
      unsettled !== null ||
      discarding !== null ||
      hold !== null,
    submit,
    /** The unsettled accept again, from its stored record alone. */
    resendAccept: () => {
      const observed = unsettled?.observed;
      if (!unsettled?.accept || observed?.kind !== "record" || returnId === null) return;
      submit(acceptIntent(returnId, unsettled.accept, observed.fingerprint));
    },
    /** Reads the page and the slot again; under a hold, first removes that key. Sends nothing. */
    check: () => {
      void whenReachable(() => router.refresh());
      // a submit on its way or a dialog that is opening reads the slot itself: overtaking it would leave it unfinished
      if (scope === null || lock.current || dialogOpen.current) return;
      const mine = ++epoch.current;
      // what the removal answers proves nothing: only the read that follows decides
      if (hold !== null) clearProven(tabStorage(), scope, hold.key);
      void reconcile(scope, () => mine === epoch.current, hold);
    },
    dismiss: () => {
      setNotice(null);
      setProblem(null);
    },
    openDiscard: discard.openDiscard,
    cancelDiscard: discard.cancelDiscard,
    confirmDiscard: discard.confirmDiscard,
  };
}

export type ReturnOperationHandle = ReturnType<typeof useReturnOperation>;

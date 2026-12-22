"use client";

import { startTransition, useEffect, useMemo, useRef, useState } from "react";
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
  type PendingRead,
  type PendingScope,
  type ReturnOperation,
} from "@/lib/returns/pending-operation";
import { RETURNS_UI_VERSION, RETURNS_UI_VERSION_FIELD } from "@/lib/returns/ui-version";
import type { Dictionary } from "@/messages/en";

/**
 * Wave 3b-1b-3 — the ONE client owner of a return operation: restore, a synchronous lock, the pending record, the
 * FormData, the call, the settlement, what staff are told, and the explicit discard. No form talks to the pending
 * storage itself, and nothing is ever resent without a press.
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

/** The slot's record as a person is shown it. `observed` is its key, or the raw text of an unreadable one. */
export interface Unsettled {
  readonly observed: string;
  readonly starts: number;
  readonly fingerprint: string | null;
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
}

function unsettledOf(read: PendingRead): Unsettled | null {
  if (read.status === "found") {
    const { key, starts, fingerprint } = read.record;
    return { observed: key, starts, fingerprint };
  }
  return read.status === "invalid"
    ? { observed: read.observed, starts: 0, fingerprint: null }
    : null;
}

export function useReturnOperation(options: ReturnOperationOptions) {
  const { operation, identity, orderId, returnId, t } = options;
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
  const [unsettled, setUnsettled] = useState<Unsettled | null>(null);
  const [discarding, setDiscarding] = useState<{ readonly changed: boolean } | null>(null);
  const lock = useRef(false);
  const shown = useRef<Unsettled | null>(null);
  const lastIntent = useRef<ReturnIntent | null>(null);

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

  const failed = (text: string) => setNotice({ tone: "error", text, state: { status: "idle" } });

  const call = (data: FormData) =>
    new Promise<ReturnActionState>((resolve) => {
      startTransition(async () => {
        try {
          resolve(await options.action({ status: "idle" }, data));
        } catch {
          // a thrown or lost response may still have been carried out
          resolve({
            status: "error",
            message: t.returnGuard.unknownResult,
            fieldErrors: {},
            kind: "unknown",
            sent: true,
            pending: "keep",
          });
        }
      });
    });

  /** `expected` is the key a resend is for: with that record gone, a new key must not be minted in its place. */
  const perform = async (
    at: PendingScope,
    choose: () => Promise<ReturnIntent | null>,
    expected: string | null,
  ) => {
    const intent = await choose();
    if (intent === null) return failed(t.returnOps.mismatch);
    const storage = tabStorage();
    if (expected !== null) {
      const now = await readPending(storage, at);
      if (now.status === "unavailable") return failed(t.returnOps.storage);
      if (unsettledOf(now)?.observed !== expected) {
        setUnsettled(unsettledOf(now));
        return failed(t.returnOps.settledElsewhere);
      }
    }
    const held = await beginPending(storage, at, await intent.fingerprint());
    if (held.status === "unavailable") return failed(t.returnOps.storage);
    if (held.status === "mismatch") {
      setUnsettled(unsettledOf({ status: "found", record: held.record }));
      return failed(t.returnOps.mismatch);
    }
    if (held.status === "invalid") {
      setUnsettled(unsettledOf(held));
      return failed(t.returnOps.unreadable);
    }
    lastIntent.current = intent;

    const data = new FormData();
    data.set(RETURNS_UI_VERSION_FIELD, RETURNS_UI_VERSION);
    data.set("orderId", orderId);
    if (returnId !== null) data.set("returnId", returnId);
    for (const [name, value] of intent.fields) data.append(name, value);
    data.set("idempotencyKey", held.key);
    data.set(PENDING_REUSED_FIELD, String(held.reused));

    const answer = await call(data);
    const settled = settlePending(storage, at, held, answer);
    const left = unsettledOf(await readPending(storage, at));
    if (answer.status === "success") {
      setUnsettled(left);
      setNotice({
        tone: "success",
        text: options.successText(answer.result, intent),
        state: answer,
      });
      options.onSuccess?.();
      router.refresh();
    } else if (answer.status === "error") {
      // a sole plain denial names no earlier attempt, so no panel claims one either
      setUnsettled(answer.plain === true && !settled.shared ? null : left);
      setNotice({
        tone: "error",
        text: answerMessage(at.operation, answer, settled, t.returnGuard),
        state: answer,
      });
    }
  };

  const run = (choose: () => Promise<ReturnIntent | null>, expected: string | null = null) => {
    if (scope === null || lock.current || discarding !== null) return;
    lock.current = true;
    setBusy(true);
    setNotice(null);
    void perform(scope, choose, expected).finally(() => {
      lock.current = false;
      setBusy(false);
    });
  };

  /** The same intent again, under the same key: what was last sent, else whichever candidate matches the record. */
  const resend = (candidates: readonly ReturnIntent[]) => {
    const wanted = unsettled?.fingerprint ?? null;
    if (unsettled === null || wanted === null) return;
    const all = lastIntent.current === null ? candidates : [lastIntent.current, ...candidates];
    run(async () => {
      for (const candidate of all) {
        if ((await candidate.fingerprint()) === wanted) return candidate;
      }
      return null;
    }, unsettled.observed);
  };

  /** The slot now; `undefined` when it cannot be read, which is not the same as nothing saved. */
  const read = async (): Promise<Unsettled | null | undefined> => {
    if (scope === null) return undefined;
    const now = await readPending(tabStorage(), scope);
    if (now.status !== "unavailable") return unsettledOf(now);
    failed(t.returnOps.storage);
    return undefined;
  };

  return {
    busy,
    notice,
    unsettled,
    discarding,
    /** Why nothing can be started here, when it is not about the return's own state. */
    blocked: unusable ? t.returnOps.storage : null,
    ready: scope !== null && restored && !unusable && !busy,
    submit: (intent: ReturnIntent) => run(() => Promise.resolve(intent)),
    resend,
    check: () => {
      router.refresh();
      void read().then((now) => {
        if (now !== undefined) setUnsettled(now);
      });
    },
    dismiss: () => setNotice(null),
    openDiscard: async () => {
      if (lock.current) return;
      const now = await read();
      if (now === undefined) return;
      setUnsettled(now);
      if (now === null) return;
      shown.current = now;
      setDiscarding({ changed: false });
    },
    cancelDiscard: () => setDiscarding(null),
    /** Gives the key up only if the slot still holds exactly what the dialog was opened on. */
    confirmDiscard: async (): Promise<boolean> => {
      if (scope === null || shown.current === null) return false;
      const now = await read();
      if (now === undefined) {
        setDiscarding(null);
        return false;
      }
      const seen = shown.current;
      if (now !== null && (now.observed !== seen.observed || now.starts !== seen.starts)) {
        shown.current = now;
        setUnsettled(now);
        setDiscarding({ changed: true });
        return false;
      }
      const result =
        now === null ? null : discardPending(tabStorage(), scope, seen.observed).status;
      if (result === "kept") {
        setDiscarding({ changed: true });
        return false;
      }
      setDiscarding(null);
      if (result === "unavailable") {
        failed(t.returnOps.storage);
        return false;
      }
      lastIntent.current = null;
      setUnsettled(null);
      setNotice(null);
      return true;
    },
  };
}

export type ReturnOperationHandle = ReturnType<typeof useReturnOperation>;

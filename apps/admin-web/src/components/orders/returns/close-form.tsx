"use client";

import type { FormEvent } from "react";
import { Button } from "@platform/ui";
import { advanceReturnAction } from "@/app/orders/[orderId]/returns/actions";
import { advanceableReturnStatusesFrom, hasDedicatedActionFrom } from "@/lib/return-lifecycle";
import type { Dictionary } from "@/messages/en";
import { OperationShell } from "./operation-shell";
import { refundOutstanding } from "./refund-forms";
import { canPress, formShown, returnIntent, type ReturnFormProps } from "./return-form";
import { useReturnOperation } from "./use-return-operation";

/** The button a `USE_NAMED_ACTION` refusal points to; an action this screen does not know names nothing. */
function actionLabel(action: string, t: Dictionary): string | null {
  const copy = t.returnLifecycle;
  const labels: Readonly<Record<string, string>> = {
    decision: `${copy.approve} / ${copy.reject}`,
    rma: copy.generateRma,
    "mark-received": copy.markReceived,
    inspection: `${copy.inspectionPass} / ${copy.inspectionFail}`,
    "accept-decision": copy.acceptItems,
    "reject-items": copy.rejectItems,
    resolution: copy.resolve,
  };
  return Object.hasOwn(labels, action) ? (labels[action] ?? null) : null;
}

/** The generic transition, which may only close. */
export function CloseForm(props: ReturnFormProps) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const copy = t.returnLifecycle;
  const handle = useReturnOperation({
    operation: "close",
    identity,
    orderId,
    returnId: returnRequest.id,
    version: returnRequest.version,
    allowed: permitted && fresh,
    action: advanceReturnAction,
    t,
    successText: () => copy.closeDone,
  });
  const { status } = returnRequest;
  const eligible =
    fresh &&
    !refundOutstanding(returnRequest) &&
    !hasDedicatedActionFrom(status) &&
    advanceableReturnStatusesFrom(status).includes("closed");
  const intent = () => returnIntent("close", returnRequest, [["toStatus", "closed"]]);

  const state = handle.notice?.state;
  const named =
    state?.status === "error" && state.details?.code === "USE_NAMED_ACTION"
      ? actionLabel(state.details.action, t)
      : null;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canPress(eligible, handle)) handle.submit(intent());
  };

  return (
    <OperationShell
      operation="close"
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      visible={formShown(permitted, eligible, handle)}
      reenterHint={t.returnOps.reenter}
      notice={named !== null && <span>{copy.useInstead.replace("{action}", named)}</span>}
    >
      <form onSubmit={submit}>
        <Button
          type="submit"
          size="sm"
          variant="outline"
          loading={handle.busy}
          disabled={!canPress(eligible, handle)}
        >
          {handle.busy ? copy.closing : copy.close}
        </Button>
      </form>
    </OperationShell>
  );
}

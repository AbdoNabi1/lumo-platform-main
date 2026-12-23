"use client";

import { useContext, type ComponentProps, type RefObject } from "react";
import { ConfirmDialog } from "./confirm-dialog";
import { CloseFocusContext } from "./operation-shell";

/** The confirm of an accept, first send and resend alike: focus goes back to what opened it, or to what is left. */
export function AcceptDialog({
  opener,
  ...props
}: Omit<ComponentProps<typeof ConfirmDialog>, "onClosed"> & {
  readonly opener: RefObject<HTMLButtonElement | null>;
}) {
  const closeFocus = useContext(CloseFocusContext);
  return <ConfirmDialog {...props} onClosed={() => closeFocus(opener.current)} />;
}

import { startTransition, useEffect, useRef, type FormEvent } from "react";

/**
 * A server-action form that keeps what was typed when it is refused. React empties a form after its
 * `action` runs, refused or not; dispatching from `onSubmit` does not, so the reset is done here and
 * only after a success. Keep `action={...}` on the form for a submit made before hydration.
 */
export function useKeptForm(
  dispatch: (data: FormData) => void,
  state: { readonly status: string },
) {
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (state.status === "success") ref.current?.reset();
  }, [state]);
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    // Which button was pressed is part of the answer (Approve / Reject); `FormData` leaves it out.
    const { submitter } = event.nativeEvent as SubmitEvent;
    if (submitter instanceof HTMLButtonElement && submitter.name !== "") {
      data.append(submitter.name, submitter.value);
    }
    startTransition(() => dispatch(data));
  };
  return { ref, onSubmit };
}

import { useEffect, useState, type RefObject } from "react";

/**
 * A box filled before the page was ready holds a value React's state does not: its next render
 * would empty it, and a chosen parent would fall back to none. Read them once, on mount.
 */
export function useTypedBeforeReady(
  form: RefObject<HTMLFormElement | null>,
  setters: Readonly<Record<string, (value: string) => void>>,
): void {
  // The setters of the first render: they are state setters, the same for the form's whole life.
  const [first] = useState(setters);
  useEffect(() => {
    if (form.current === null) return;
    const data = new FormData(form.current);
    for (const [name, set] of Object.entries(first)) {
      const value = data.get(name);
      if (typeof value === "string" && value !== "") set(value);
    }
  }, [form, first]);
}

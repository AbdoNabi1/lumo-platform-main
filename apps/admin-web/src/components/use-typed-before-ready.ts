import { useEffect, useState, type RefObject } from "react";

/**
 * A box filled before the page was ready holds a value React's state does not: its next render
 * would empty it, and a chosen parent would fall back to none. Read them once, on mount.
 *
 * A browser that restores a page fills the handle box too. A handle equal to the suggestion for the
 * restored boxes is not kept as typed, so that it goes on following the name.
 */
export function useTypedBeforeReady(
  form: RefObject<HTMLFormElement | null>,
  setters: Readonly<Record<string, (value: string) => void>>,
  suggestion: (box: (name: string) => string) => string,
): void {
  // The first render's: state setters and a pure function, the same for the form's whole life.
  const [first] = useState(() => ({ setters, suggestion }));
  useEffect(() => {
    if (form.current === null) return;
    const data = new FormData(form.current);
    const box = (name: string) => {
      const value = data.get(name);
      return typeof value === "string" ? value : "";
    };
    const suggested = first.suggestion(box);
    for (const [name, set] of Object.entries(first.setters)) {
      const value = box(name);
      if (value !== "" && !(name === "slug" && value === suggested)) set(value);
    }
  }, [form, first]);
}

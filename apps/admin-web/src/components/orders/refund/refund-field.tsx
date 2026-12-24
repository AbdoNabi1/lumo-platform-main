import type { ReactNode } from "react";

/** `{name}` slots filled with text. Client-safe. */
export const fill = (template: string, values: Readonly<Record<string, string>>): string =>
  template.replace(/\{(\w+)\}/g, (slot, name: string) => values[name] ?? slot);

/** What is wrong with the field that names it in `aria-describedby`. */
export function Problem({ id, children }: { readonly id: string; readonly children: ReactNode }) {
  return (
    <p id={id} className="text-destructive text-xs">
      {children}
    </p>
  );
}

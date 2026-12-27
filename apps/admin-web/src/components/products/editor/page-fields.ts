import { PRODUCT_FORM_ID } from "./field";
import { isQuantityField } from "./stock-drafts";

/**
 * Every field joined to the page's form: under each name, what would be posted, in page order.
 * Quantities are left out: what was typed into them is tracked per target, against what was
 * saved (see `useStockDrafts`), so a refresh or an older save can never make one look saved.
 */
export type PageFields = ReadonlyMap<string, string>;

export function readPageFields(): PageFields {
  const form = document.getElementById(PRODUCT_FORM_ID);
  const values = new Map<string, string[]>();
  if (form instanceof HTMLFormElement) {
    for (const [name, value] of new FormData(form)) {
      if (isQuantityField(name)) continue;
      const text = typeof value === "string" ? value : value.name;
      // Each ticked box is a field of its own: one the server adds cannot hide another's change.
      const key = name === "categoryIds" ? `${name}:${text}` : name;
      const list = values.get(key) ?? [];
      list.push(text);
      values.set(key, list);
    }
  }
  return new Map([...values].map(([name, list]) => [name, JSON.stringify(list)]));
}

/** Two equal pages mean nothing changed. */
export function samePageFields(a: PageFields, b: PageFields): boolean {
  return a.size === b.size && [...a].every(([name, value]) => b.get(name) === value);
}

/**
 * What counts as saved once the server has spoken. `reference` is what the server was last known to
 * hold as this page shows it (what the answered save posted, else the saved page), `before` the page
 * just ahead of the server's words, `now` the page with them drawn. A field that was changed since
 * `reference` and still shows that change stays unsaved; every other field is saved as it reads now,
 * so what the server normalised, created or removed is not counted as a change.
 */
export function rebasePageFields(
  reference: PageFields,
  before: PageFields,
  now: PageFields,
): PageFields {
  const saved = new Map<string, string>();
  for (const name of new Set([...reference.keys(), ...before.keys(), ...now.keys()])) {
    const unsent = before.get(name) !== reference.get(name) && now.get(name) === before.get(name);
    const value = unsent ? reference.get(name) : now.get(name);
    if (value !== undefined) saved.set(name, value);
  }
  return saved;
}

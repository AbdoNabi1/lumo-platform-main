/** The longest base kept in front of the short code; a menu's handle holds 60 characters. */
const BASE_MAX = 50;

/** FNV-1a over the text's UTF-16 units: 7 characters of `[a-z0-9]`, the same for the same text everywhere. */
function shortCode(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(7, "0");
}

/**
 * The handle a name suggests. An English name gives its own words; an Arabic one, whose letters a
 * web address cannot hold, gives the kind (or its English part) and a short code of the name.
 *
 * It depends on nothing but what is passed in, on purpose. A handle is unique in the shop, so a form
 * sent again after a lost answer, from another tab or tomorrow, asks for the same handle and is
 * refused as taken: it can never make a second record. Two names with one code are refused too, and
 * the merchant changes the handle, which is on the screen.
 */
export function suggestHandle(
  kind: "brand" | "category" | "collection" | "menu",
  name: string,
  { scope = "", reserved = [] }: { scope?: string; reserved?: readonly string[] } = {},
): string {
  const text = name.normalize("NFC").trim().replace(/\s+/g, " ");
  if (text === "") return "";
  const plain = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const base = plain
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
  const says =
    base !== "" &&
    base.length <= BASE_MAX &&
    scope === "" &&
    !reserved.includes(base) &&
    !/[\p{L}\p{N}]/u.test(plain.replace(/[a-z0-9]/g, ""));
  if (says) return base;
  const start = base === "" ? kind : base.slice(0, BASE_MAX).replace(/-$/, "");
  return `${start}-${shortCode(JSON.stringify([text, scope]))}`;
}

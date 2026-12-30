export const DISCOUNT_CODE_PATTERN = /^(?:[A-Z0-9_-]|(?=\p{Script=Arabic})\p{Letter}){3,32}$/u;

/** Normalize a merchant-entered discount code consistently at every boundary. */
export function normalizeCode(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/[\u0640\p{Cf}]/gu, "")
    .replace(/\p{Script_Extensions=Arabic}/gu, (character) =>
      /\p{Mark}/u.test(character) ? "" : character,
    )
    .replace(/[\u0660-\u0669\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) % 16))
    .trim()
    .toUpperCase();
}

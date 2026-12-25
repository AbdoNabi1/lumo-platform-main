import { readSession } from "@/lib/auth/session";
import type { Dictionary } from "@/messages/en";
import type { ReturnActionState } from "./action-state";
import { PAGE_PRINCIPAL_FIELD, PAGE_TENANT_FIELD } from "./page-account";

/**
 * Not the security control: the API authorises the real session whatever is posted. It is there so that a decision is
 * recorded under the person who read it: a page opened under one account sends nothing once another, or none, is signed
 * in. The posted ids are only compared; they are never echoed, logged or put in a URL. `"unnamed"`: the page posted no
 * account. Server-only.
 */
export async function accountRefusal(
  formData: FormData,
  t: Dictionary,
): Promise<Extract<ReturnActionState, { readonly status: "error" }> | "unnamed" | null> {
  const tenantId = formData.get(PAGE_TENANT_FIELD) ?? "";
  const principalId = formData.get(PAGE_PRINCIPAL_FIELD) ?? "";
  if (tenantId === "" || principalId === "") return "unnamed";
  const session = await readSession();
  if (session?.tenantId === tenantId && session.principalId === principalId) return null;
  return {
    status: "error",
    message: session === null ? t.formErrors.unauthorized : t.returnGuard.accountChanged,
    fieldErrors: {},
    kind: "blocked",
    sent: false,
    pending: "keep",
    notThisAccount: true,
  };
}

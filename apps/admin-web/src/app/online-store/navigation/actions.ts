"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  DEFAULT_MENU_HANDLES,
  isMenuHandle,
  LINK_TARGET_QUERY_MAX,
  RESERVED_MENU_HANDLES,
  type MenuItem,
} from "@platform/storefront-content";
import {
  createMenu,
  deleteMenu,
  searchLinkTargets,
  updateMenu,
  type LinkTargetDto,
  type LinkTargetType,
  type MenuDto,
} from "@/lib/api/online-store";
import type { MutationResult } from "@/lib/api/client";
import { newIdempotencyKey, type LiveSaveState } from "@/lib/api/mutation";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { createWithHandle } from "@/lib/new-handle";
import { isVersion } from "@/lib/online-store/action-args";
import { saveErrorState } from "@/lib/online-store/save-errors";
import { revalidateStorefront } from "@/lib/storefront-revalidate";
import type { Dictionary } from "@/messages/en";

/** A menu save's outcome: on success the saved menu (fresh broken flags and version). */
export type MenuSaveState =
  | LiveSaveState
  | { readonly status: "success"; readonly menu: MenuDto; readonly liveDelayed?: true };

const LIST_PATH = "/online-store/navigation";
const LINK_TARGET_TYPES: readonly LinkTargetType[] = ["collection", "product", "page", "policy"];

async function dictionary(): Promise<Dictionary> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  return dictionaryFor(isLocale(stored) ? stored : DEFAULT_LOCALE);
}

const invalid = (t: Dictionary, fieldErrors: Record<string, string> = {}): MenuSaveState => ({
  status: "error",
  message: t.formErrors.invalid,
  fieldErrors,
});

/**
 * A refused save in the admin's language. An oversized menu is reported on the `items` field
 * (422 INVALID_CONTENT, `items: MENU_TOO_LARGE`); its copy becomes the message too, since the
 * generic "check the highlighted fields" would point at nothing.
 */
function failure(result: Exclude<MutationResult<unknown>, { outcome: "ok" }>, t: Dictionary) {
  const state = saveErrorState(result, t);
  if (state.status !== "error") return state;
  const itemsError = state.fieldErrors["items"];
  return itemsError !== undefined && state.message === t.formErrors.invalid
    ? { ...state, message: itemsError }
    : state;
}

/** After a menu write: refresh the menu screens, then the storefront's cached shell (best effort). */
async function revalidated(handle: string): Promise<boolean> {
  revalidatePath(LIST_PATH);
  revalidatePath(`${LIST_PATH}/${encodeURIComponent(handle)}`);
  return revalidateStorefront();
}

/** A menu write's body, as an untrusted caller may send it: an object with a title and a list. */
const isMenuInput = (v: unknown): v is { handle: unknown; title: string; items: unknown[] } =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { title?: unknown }).title === "string" &&
  Array.isArray((v as { items?: unknown }).items);

/** `PUT /online-store/menus/:handle` with the version the editor loaded; one key per submit. */
export async function saveMenuAction(input: {
  handle: string;
  title: string;
  items: readonly MenuItem[];
  expectedVersion: number;
}): Promise<MenuSaveState> {
  const t = await dictionary();
  if (!isMenuInput(input) || !isMenuHandle(input.handle) || !isVersion(input.expectedVersion)) {
    return invalid(t);
  }
  const result = await updateMenu(
    input.handle,
    { title: input.title, items: input.items, expectedVersion: input.expectedVersion },
    newIdempotencyKey(),
  );
  if (result.outcome !== "ok") return failure(result, t);
  return (await revalidated(result.data.handle))
    ? { status: "success", menu: result.data }
    : { status: "success", menu: result.data, liveDelayed: true };
}

/** `POST /online-store/menus`; on success, opens the new menu. An empty handle: one is made from the title. */
export async function createMenuAction(input: {
  handle: string;
  title: string;
  items: readonly MenuItem[];
  /** The editor's attempt id, for an empty handle (`lib/new-handle.ts`). */
  attempt?: string;
}): Promise<MenuSaveState> {
  const t = await dictionary();
  if (!isMenuInput(input)) return invalid(t);
  if (input.handle !== "" && (!isMenuHandle(input.handle) || input.handle === "new")) {
    return invalid(t, { handle: t.onlineStoreNavigation.handleError });
  }
  const { handle: typed, title, items } = input;
  const result = await createWithHandle(
    {
      kind: "menu",
      typed,
      name: title,
      attempt: input.attempt,
      rest: items,
      // A menu titled "Footer" must not become the store's own footer menu.
      reserved: [...DEFAULT_MENU_HANDLES, ...RESERVED_MENU_HANDLES],
      isTaken: (message) => message.startsWith("MENU_HANDLE_TAKEN"),
    },
    (handle, key) => createMenu({ handle, title, items }, key),
  );
  if (result.outcome !== "ok") return failure(result, t);
  await revalidated(result.data.handle);
  redirect(`${LIST_PATH}/${encodeURIComponent(result.data.handle)}`);
}

/** `DELETE /online-store/menus/:handle` (no body); on success, back to the list. */
export async function deleteMenuAction(handle: string): Promise<MenuSaveState> {
  const t = await dictionary();
  if (!isMenuHandle(handle)) return invalid(t);
  const result = await deleteMenu(handle, newIdempotencyKey());
  if (result.outcome !== "ok") return failure(result, t);
  await revalidated(handle);
  redirect(LIST_PATH);
}

/** The link picker's search. Never throws: any failure is an empty list. */
export async function searchLinkTargetsAction(
  type: LinkTargetType,
  q: string,
): Promise<readonly LinkTargetDto[]> {
  if (!LINK_TARGET_TYPES.includes(type)) return [];
  const query = (typeof q === "string" ? q : "").trim().slice(0, LINK_TARGET_QUERY_MAX);
  try {
    const result = await searchLinkTargets(type, query);
    return result.outcome === "ok" ? result.data : [];
  } catch {
    return [];
  }
}

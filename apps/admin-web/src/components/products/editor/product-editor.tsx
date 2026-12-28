"use client";

import {
  startTransition,
  useActionState,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { CopyIcon, ExternalLinkIcon } from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";
import {
  createProductAction,
  duplicateProductAction,
  saveProductAction,
} from "@/app/products/actions";
import { WakeWhilePending } from "@/components/wake-while-pending";
import type { BrandDto } from "@/lib/api/brands";
import type { CategoryDto } from "@/lib/api/categories";
import type { FormState } from "@/lib/api/mutation";
import type { ProductDetailDto } from "@/lib/api/products";
import type { WeightUnit } from "@/lib/api/store-settings";
import type { Locale } from "@/lib/i18n";
import { fromMinorUnits } from "@/lib/products/money";
import type { OpeningStockLine } from "@/lib/products/opening-stock";
import type { StockView } from "@/lib/products/stock";
import { rowKey } from "@/lib/products/variant-matrix";
import type { Dictionary } from "@/messages/en";
import { HoldCreateContext, PageChangedContext, PRODUCT_FORM_ID } from "./field";
import { InventoryCard } from "./inventory-card";
import { OrganizationCard } from "./organization-card";
import { readPageFields, rebasePageFields, samePageFields, type PageFields } from "./page-fields";
import { PricingCard } from "./pricing-card";
import { SeoCard } from "./seo-card";
import { ShippingCard } from "./shipping-card";
import { StatusCard } from "./status-card";
import {
  identityOfLine,
  parseStockIdentity,
  prepareQuantities,
  stockIdentity,
  useStockDrafts,
  type InitialStockDrafts,
  type StockSubmission,
} from "./stock-drafts";
import { TitleDescriptionCard } from "./title-description-card";
import { VariantsCard } from "./variants-card";

export { PRODUCT_FORM_ID };

const INITIAL_STATE: FormState = { status: "idle" };

/** Where focus goes once the page shows it: a quantity input by its target, or a variant's. */
type FocusRequest =
  | { readonly kind: "identity"; readonly identity: string }
  | { readonly kind: "variant"; readonly variantId: string };

/** The quantity inputs on the page, whatever name (a position) they carry now. */
function quantityInputs(root: HTMLElement): HTMLInputElement[] {
  return Array.from(root.querySelectorAll<HTMLInputElement>("input[data-stock-identity]"));
}

export interface ProductEditorProps {
  readonly mode: "create" | "edit";
  /** `null` in create mode. */
  readonly product: ProductDetailDto | null;
  readonly brands: readonly BrandDto[];
  readonly categories: readonly CategoryDto[];
  /** The store currency (Settings → General): create mode's currency; edit mode shows the variant's own. */
  readonly defaultCurrency: string;
  /** The store's weight unit: weights are typed and shown in it and stored as grams. */
  readonly weightUnit: WeightUnit;
  readonly t: Dictionary;
  readonly locale: Locale;
  /** Quantities and the one location they belong to (Plan 2B-2). */
  readonly stock: StockView;
  /**
   * Opening quantities the product's creation could not write (create redirects here, flagged
   * partial): each comes back as a typed, unsaved quantity with the failure on its own input.
   */
  readonly initialStock?: readonly OpeningStockLine[] | undefined;
  /**
   * The store's public address, read from `STOREFRONT_URL` by the product page at request time.
   * `null` hides Preview. Not a `NEXT_PUBLIC_` variable: those are inlined at build time, and this
   * app's image is built without build args.
   */
  readonly storefrontUrl: string | null;
  /** Cards that own their own forms. They sit between the form cards without nesting forms. */
  readonly slots: {
    readonly media?: ReactNode;
    readonly dangerZone?: ReactNode;
  };
}

/**
 * Plan 2C-2 / 2B-2 — the one-page product editor with one Save. The `<form id="product-editor">`
 * holds only hidden ids; every input in a form card joins it with `form="product-editor"`, so cards
 * that own a form of their own (media) can sit between them without nesting forms. The options
 * editor, the variants table and the inventory card all join it: options, prices, quantities and
 * every other field save together.
 */
/**
 * The opening quantities a creation could not write, as drafts of the new product's single
 * variant at their locations, each with the failure said on it.
 */
function openingDrafts(
  lines: readonly OpeningStockLine[] | undefined,
  variantId: string | undefined,
  stock: StockView,
  failure: string,
): InitialStockDrafts | undefined {
  if (lines === undefined || lines.length === 0 || variantId === undefined) return undefined;
  const entries: Record<string, { baseline: string; draft: string }> = {};
  const errors: Record<string, string> = {};
  for (const line of lines) {
    const known =
      line.locationId === null
        ? stock.locations.length === 0
        : stock.locations.some((location) => location.id === line.locationId);
    if (!known) continue;
    const baseline = String(
      line.locationId === null
        ? 0
        : (stock.byLocation[line.locationId]?.[variantId]?.available ?? 0),
    );
    const draft = String(line.quantity);
    if (draft === baseline) continue;
    const identity = stockIdentity("single", variantId, line.locationId);
    entries[identity] = { baseline, draft };
    errors[identity] = failure;
  }
  return Object.keys(entries).length === 0 ? undefined : { entries, errors };
}

/** One quantity send: its Idempotency-Key and the text it carries, frozen while its outcome is unknown. */
interface StockAttempt {
  readonly key: string;
  readonly text: string;
}

/** What one Save sent, taken at submit time: the quantities it posted and the attempt behind each. */
interface StockSend {
  readonly posted: ReadonlyMap<string, StockSubmission>;
  readonly attempts: ReadonlyMap<
    string,
    {
      readonly attempt: StockAttempt;
      /** The attempt was still in doubt from an earlier send (this send is its retry). */
      readonly retried: boolean;
      /** Where the held attempt was registered, when that differs from the submitted identity. */
      readonly heldAt: string | null;
    }
  >;
}

/**
 * The attempt still in doubt for an identity. An unqualified identity (`...@`) whose draft the page
 * has not yet moved to the registered location also finds the attempt registered at that location:
 * the draft and its key must meet whichever of the two the page is showing.
 */
function heldAttempt(
  attempts: ReadonlyMap<string, StockAttempt>,
  identity: string,
): { attempt: StockAttempt; registeredAt: string | null } | undefined {
  const exact = attempts.get(identity);
  if (exact !== undefined) return { attempt: exact, registeredAt: null };
  if (!identity.endsWith("@")) return undefined;
  const base = parseStockIdentity(identity);
  for (const [registered, attempt] of attempts) {
    const target = parseStockIdentity(registered);
    if (
      target.locationId !== null &&
      target.scope === base.scope &&
      target.subject === base.subject
    ) {
      return { attempt, registeredAt: registered };
    }
  }
  return undefined;
}

export function ProductEditor(props: ProductEditorProps) {
  const {
    mode,
    product,
    brands,
    categories,
    defaultCurrency,
    weightUnit,
    t,
    locale,
    stock,
    initialStock,
    storefrontUrl,
    slots,
  } = props;
  const action = mode === "create" ? createProductAction : saveProductAction;
  // Whether the page's other fields differ from what was loaded or last saved. The quantities are
  // counted apart, through the drafts, so that a refresh can never make an unsaved one look saved.
  const [fieldsDirty, setFieldsDirty] = useState(false);
  const [title, setTitle] = useState(product?.name ?? "");
  const [description, setDescription] = useState(product?.description ?? "");
  const [pendingRemovals, setPendingRemovals] = useState(0);
  const [optionCount, setOptionCount] = useState(product?.options.length ?? 0);
  // What was typed into the quantity inputs, kept here so it outlives a server refresh and the
  // cards that draw it; a Save posts only the quantities in it that were touched.
  // Only the page as it arrived: a later refresh must not bring a settled quantity back.
  const [opening] = useState(() =>
    openingDrafts(initialStock, product?.variants[0]?.id, stock, t.productEditor.stockSaveFailed),
  );
  const drafts = useStockDrafts(opening);
  const applyLines = drafts.apply;
  const beginSubmission = drafts.begin;
  const pruneDrafts = drafts.prune;
  // Unresolved stock intent counts as an unsaved change, at any location.
  const dirty = fieldsDirty || drafts.touchedIdentities.length > 0;
  // The quantity attempts still in doubt, by identity: the key and the exact text they were sent with.
  // An entry lives only while its outcome is unresolved; a validation failure or a definitive answer
  // removes it, so the next Save reads the input again and starts a new attempt with a new key.
  const stockAttempts = useRef(new Map<string, StockAttempt>());
  // What each Save sent, found again by the very FormData it posted.
  const stockSends = useRef(new WeakMap<FormData, StockSend>());
  // The page's other fields as each Save posted them.
  const pageSends = useRef(new WeakMap<FormData, PageFields>());
  // What a successful save posted, until its answer is drawn, and the fields as last read.
  const acknowledged = useRef<PageFields | null>(null);
  const shown = useRef<PageFields>(new Map());
  // The action wrapper settles a send's stock outcome BEFORE it hands the answer to React: once the
  // answer renders, Save is enabled, and a press then must already find the attempt (key, frozen
  // text, location) the answer left in doubt. Nothing here waits for an effect.
  const settleStock = (send: StockSend, result: FormState): void => {
    const lines = result.status === "idle" ? undefined : result.stock;
    for (const [field, item] of send.posted) {
      const line = lines?.find((entry) => entry.field === field);
      const sent = send.attempts.get(item.identity);
      // Still in doubt: the answer says so, or this was a retry the save never got to settle
      // (stopped before the stock step, or failed validation first). Anything else is definitive
      // about THIS send: saved, refused, or never sent at all, so nothing is kept.
      const inDoubt =
        line?.unresolved === true ||
        (sent?.retried === true && (line === undefined || line.outcome === "notAttempted"));
      stockAttempts.current.delete(item.identity);
      if (sent?.heldAt != null) stockAttempts.current.delete(sent.heldAt);
      if (inDoubt && sent !== undefined) {
        // The draft moves to the location the answer names (any outcome, a stopped line too), so
        // the attempt moves with it: its key must still be found where the draft is sent from.
        const registered =
          item.identity.endsWith("@") && line?.locationId != null
            ? `${item.identity}${line.locationId}`
            : item.identity;
        stockAttempts.current.set(registered, sent.attempt);
      }
    }
    // The drafts follow in the transition the answer itself belongs to (an update after an `await`
    // in an Action must be one), so the lock, the messages and the answer draw in one render.
    const fieldErrors = result.status === "error" ? result.fieldErrors : {};
    startTransition(() => applyLines(lines ?? [], send.posted, fieldErrors));
  };
  const [state, formAction, isPending] = useActionState(
    async (previous: FormState, data: FormData): Promise<FormState> => {
      const send = stockSends.current.get(data);
      stockSends.current.delete(data);
      const sent = pageSends.current.get(data);
      let result: FormState;
      try {
        result = await action(previous, data);
      } catch (error) {
        if (mode === "create") throw error;
        const lines = [...(send?.posted ?? new Map<string, StockSubmission>())].map(
          ([field, item]) => {
            const identity = parseStockIdentity(item.identity);
            return {
              field,
              variantId: identity.scope === "single" ? identity.subject : null,
              rowKey: identity.scope === "row" ? identity.subject : null,
              locationId: identity.locationId,
              value: Number(item.text),
              outcome: "refused" as const,
              unresolved: true,
            };
          },
        );
        result = {
          status: "error",
          message: t.formErrors.unexpected,
          fieldErrors: {},
          stock: lines,
        };
      }
      if (send !== undefined && send.posted.size > 0) settleStock(send, result);
      // Read before the answer is drawn: it still holds what was typed while the save ran.
      shown.current = readPageFields();
      acknowledged.current = result.status === "success" ? (sent ?? null) : null;
      if (mode === "create" && result.status === "success" && result.redirectTo !== undefined) {
        window.location.assign(result.redirectTo);
      }
      return result;
    },
    INITIAL_STATE,
  );
  // The location the variants table shows. It lives here, not in the table, which remounts when a
  // price or tracking is saved; `null` is the default location.
  const [chosenLocationId, setChosenLocationId] = useState<string | null>(null);
  const activeLocationId =
    chosenLocationId !== null &&
    stock.locations.some((location) => location.id === chosenLocationId)
      ? chosenLocationId
      : stock.defaultLocationId;
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(() => {
    const first = opening === undefined ? undefined : Object.keys(opening.entries)[0];
    return first === undefined ? null : { kind: "identity", identity: first };
  });
  const [hint, setHint] = useState<"quantity" | "unavailable" | null>(null);
  // The variant whose tracking the dialog is switching on; the hint waits until the page shows it.
  const trackingVariant = useRef<string | null>(null);
  const onTrackingRequested = useCallback((variantId: string | null) => {
    trackingVariant.current = variantId;
    if (variantId === null) setHint(null);
  }, []);
  const onPlanChange = useCallback(
    (summary: { adds: number; removes: number }) => setPendingRemovals(summary.removes),
    [],
  );

  // What the page's fields (the quantities aside) hold as far as the server knows them. Save stays
  // off until the fields differ from it, and goes off again when a change is undone. A new answer
  // or a new `product` moves it, never over an edit that was not sent.
  const saved = useRef<PageFields | null>(null);
  const answered = useRef(state);
  // An event was heard and the page not yet compared for it.
  const unread = useRef(false);
  useEffect(() => {
    const now = readPageFields();
    const isAnswer = answered.current !== state;
    answered.current = state;
    // A refused save leaves what was saved as it was.
    if (!isAnswer || state.status !== "error") {
      const reference = (isAnswer ? acknowledged.current : null) ?? saved.current;
      // While an edit is uncompared, nothing that differs from the reference can be taken for the
      // server's: rather unsaved once too often than saved once too often.
      const before = unread.current ? now : shown.current;
      saved.current = reference === null ? now : rebasePageFields(reference, before, now);
      setFieldsDirty(!samePageFields(saved.current, now));
    }
    shown.current = now;
  }, [state, product]);

  // The first refused quantity gets the focus. Purely visual: what the answer means for each
  // quantity (its retry key, frozen text, drafts) was recorded by the action wrapper before the
  // answer reached this render, and nothing here reads or writes it again.
  useEffect(() => {
    if (state.status === "idle") return;
    const lines = state.stock;
    if (lines === undefined) return;
    const refused = lines.find((line) => line.outcome === "refused");
    const identity = refused === undefined ? null : identityOfLine(refused);
    if (identity !== null) setFocusRequest({ kind: "identity", identity });
  }, [state]);

  const errors: Readonly<Record<string, string>> =
    state.status === "error" ? state.fieldErrors : {};
  const variant =
    product !== null && product.variants.length === 1 && product.options.length === 0
      ? product.variants[0]
      : undefined;
  const hasVariantFields = mode === "create" || variant !== undefined;
  const editor = t.productEditor;
  const currency = variant?.currency ?? defaultCurrency;

  // Only the editor's own fields count: the media card and the variant dialog submit their own
  // forms, so typing there never changes the snapshot.
  // React's handlers, never `addEventListener` here: a listener of our own runs before React's, a
  // browser draws React's pending updates between the two, and state set there gives a controlled
  // field its old value back before `onChange` has read the key. React's handlers also hear the
  // menus, which are drawn outside this element. The comparison itself waits for the next task,
  // when what a click changed is on the page.
  const root = useRef<HTMLDivElement>(null);
  const pendingCompare = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const compareLater = useCallback(() => {
    unread.current = true;
    clearTimeout(pendingCompare.current);
    pendingCompare.current = setTimeout(() => {
      unread.current = false;
      if (saved.current === null) return;
      shown.current = readPageFields();
      setFieldsDirty(!samePageFields(saved.current, shown.current));
    });
  }, []);
  useEffect(() => () => clearTimeout(pendingCompare.current), []);

  // The dialog switched a variant's tracking on and the page now shows it as tracked: say where
  // the quantity is entered, and point at the variant's own quantity input.
  useEffect(() => {
    const variantId = trackingVariant.current;
    if (variantId === null || product === null) return;
    if (
      product.variants.find((candidate) => candidate.id === variantId)?.tracksInventory !== true
    ) {
      return;
    }
    trackingVariant.current = null;
    setFocusRequest({ kind: "variant", variantId });
  }, [product]);

  // Moves focus to its target as soon as the page has it. A dialog still open would hand focus
  // straight back to itself, so this waits for it to close; the page changing under it (a server
  // refresh, the dialog's exit) is what it watches for.
  useEffect(() => {
    const element = root.current;
    if (focusRequest === null || element === null) return;
    const attempt = (): boolean => {
      if (document.querySelector('[role="dialog"][data-state="open"]') !== null) return false;
      if (focusRequest.kind === "identity") {
        const input = quantityInputs(element).find(
          (candidate) => candidate.dataset["stockIdentity"] === focusRequest.identity,
        );
        if (input === undefined) {
          // The table shows one location at a time: show the one this quantity belongs to.
          const target = parseStockIdentity(focusRequest.identity);
          if (
            target.scope === "row" &&
            target.locationId !== null &&
            target.locationId !== activeLocationId &&
            stock.locations.some((location) => location.id === target.locationId)
          ) {
            setChosenLocationId(target.locationId);
          }
          return false;
        }
        input.focus();
        return true;
      }
      const variant = product?.variants.find(
        (candidate) => candidate.id === focusRequest.variantId,
      );
      if (variant?.tracksInventory !== true) return false;
      const input = quantityInputs(element).find(
        (candidate) => candidate.dataset["variantId"] === focusRequest.variantId,
      );
      if (input !== undefined) {
        input.focus();
        setHint("quantity");
        return true;
      }
      if (stock.readOnlyReason === null) return false;
      // Stock could not be read, so there is no input to point at: say so, and rest focus on the
      // variant's own Edit button, which stays.
      const edit = Array.from(element.querySelectorAll<HTMLElement>("[data-edit-variant]")).find(
        (candidate) => candidate.dataset["editVariant"] === focusRequest.variantId,
      );
      if (edit === undefined) return false;
      edit.focus();
      setHint("unavailable");
      return true;
    };
    const finish = () => setFocusRequest(null);
    if (attempt()) {
      finish();
      return;
    }
    const observer = new MutationObserver(() => {
      if (attempt()) {
        observer.disconnect();
        finish();
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "aria-hidden", "value"],
    });
    return () => observer.disconnect();
  }, [focusRequest, product, stock.readOnlyReason, stock.locations, activeLocationId]);

  // The single variant's own cards (price, inventory, shipping) give way to the table the moment
  // options are typed; the server decides by the options it receives.
  const showSingleVariantCards = hasVariantFields && optionCount === 0;
  // A fresh server state (after a save) starts the card over from it. Stock is not part of it:
  // quantities follow the server by themselves, and a remount would drop what is typed or refused.
  const variantsKey =
    product === null
      ? ""
      : JSON.stringify([
          product.options,
          product.variants.map((v) => [v.id, v.selection, v.priceAmountMinor, v.tracksInventory]),
        ]);

  // A row that is gone after a save (a removed variant) leaves no input to settle its quantity:
  // forget it, or it would keep the page "unsaved" for ever. Only when the variants themselves
  // changed, never because of stock.
  const prunedFor = useRef(variantsKey);
  useEffect(() => {
    if (prunedFor.current === variantsKey) return;
    prunedFor.current = variantsKey;
    if (product === null) return;
    const variantIds = new Set(product.variants.map((candidate) => candidate.id));
    const rowKeys = new Set(product.variants.map((candidate) => rowKey(candidate.selection)));
    pruneDrafts((identity) => {
      const target = parseStockIdentity(identity);
      return target.scope === "row" ? rowKeys.has(target.subject) : variantIds.has(target.subject);
    });
  }, [variantsKey, product, pruneDrafts]);

  // Only a product the store shows can be previewed; `storefrontUrl` is null when it is not set.
  const previewHref =
    product !== null &&
    storefrontUrl !== null &&
    (product.status === "published" || product.status === "unlisted")
      ? `${storefrontUrl.replace(/\/+$/, "")}/products/${product.slug}`
      : null;

  // Creating ends on another page: from the press until a refusal nothing more can be typed here,
  // as the redirect would drop it.
  const [createdFrom, setCreatedFrom] = useState<FormState | null>(null);
  const created =
    mode === "create" &&
    createdFrom !== null &&
    state.status === "success" &&
    state !== createdFrom;
  const leaving =
    createdFrom !== null && !created && (createdFrom === state || state.status !== "error");
  const [showCreatedNotice, setShowCreatedNotice] = useState(false);
  useEffect(() => {
    if (!created) return;
    const timer = setTimeout(() => setShowCreatedNotice(true), 10_000);
    return () => clearTimeout(timer);
  }, [created]);
  useEffect(() => {
    if (!created) return;
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [created]);

  // Set by the media card while a new product's images are still uploading.
  const [imagesUploading, setImagesUploading] = useState(false);

  const saveLabel = isPending ? editor.saving : mode === "create" ? editor.create : editor.save;
  // Shown after every successful save and gone with the next edit.
  const showSaved = state.status === "success" && !state.partial && !dirty && !isPending;

  // A prevented submit with the form's data and an explicit transition, never a native form
  // action: React resets a form's controls when its action finishes, and a refused save must keep
  // what was typed. Edit mode leaves out every quantity nobody touched, so a number the page
  // remembers can never overwrite stock that changed since.
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    // The button is off in both cases; a submit by Enter still arrives here.
    if (isPending || imagesUploading || created) return;
    if (
      pendingRemovals > 0 &&
      !window.confirm(editor.confirmRemoveVariants.replace("{count}", String(pendingRemovals)))
    ) {
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(form);
    if (mode === "create") data.set("clientRedirect", "1");
    const posted = new Map(prepareQuantities(form, data, drafts, mode));
    const attempts = new Map<
      string,
      { attempt: StockAttempt; retried: boolean; heldAt: string | null }
    >();
    for (const [field, item] of posted) {
      const held = heldAttempt(stockAttempts.current, item.identity);
      const existing = held?.attempt;
      const attempt = existing ?? { key: crypto.randomUUID(), text: item.text };
      attempts.set(item.identity, {
        attempt,
        retried: existing !== undefined,
        heldAt: held?.registeredAt ?? null,
      });
      data.set(field, attempt.text);
      posted.set(field, { ...item, text: attempt.text });
      data.set(`stock-key-${field}`, attempt.key);
      if (existing !== undefined) data.set(`stock-retry-${field}`, "1");
    }
    stockSends.current.set(data, { posted, attempts });
    pageSends.current.set(data, readPageFields());
    beginSubmission(posted);
    trackingVariant.current = null;
    setFocusRequest(null);
    setHint(null);
    if (mode === "create") setCreatedFrom(state);
    startTransition(() => formAction(data));
  }

  return (
    <>
      {showCreatedNotice && state.status === "success" && (
        <p role={state.partial ? "alert" : "status"}>
          {state.partial ? editor.partiallySaved : editor.createdNotice}{" "}
          {/* A browser navigation still works if the router transition is suspended. */}
          <a href={state.redirectTo ?? "/products"}>
            {state.redirectTo && state.redirectTo !== "/products"
              ? editor.openProduct
              : editor.openProducts}
          </a>
          .
        </p>
      )}
      <div
        ref={root}
        inert={leaving || created}
        className="flex flex-col gap-6"
        // Not a control: it only hears the events of the controls inside it.
        role="presentation"
        onInput={compareLater}
        onChange={compareLater}
        onClick={compareLater}
        onKeyUp={compareLater}
        // Leaving a box can commit what it holds (a typed tag).
        onBlur={compareLater}
      >
        <WakeWhilePending pending={isPending} />
        {/* noValidate: the quantity pattern is a hint for the keyboard and the first check, never the
          last one; a malformed number goes to the server's own localized message instead of a
          browser tooltip in the browser's language. */}
        <form id={PRODUCT_FORM_ID} onSubmit={submit} noValidate>
          {product !== null && <input type="hidden" name="productId" value={product.id} />}
          {variant !== undefined && <input type="hidden" name="variantId" value={variant.id} />}
          {hasVariantFields && <input type="hidden" name="hasVariantFields" value="1" />}
        </form>

        {/* top-16: below the app shell's sticky 64px header (h-16, z-30). At top-0 the header
          covered this bar once the page scrolled, so clicking Save hit the header instead. */}
        <div className="bg-background/95 sticky top-16 z-20 flex flex-wrap items-center justify-end gap-3 py-2 backdrop-blur">
          {product !== null && (
            <div className="me-auto flex flex-wrap items-center gap-2">
              {previewHref !== null && (
                <Button variant="outline" size="sm" asChild>
                  <a href={previewHref} target="_blank" rel="noopener noreferrer">
                    <ExternalLinkIcon aria-hidden="true" />
                    {editor.preview}
                  </a>
                </Button>
              )}
              <DuplicateForm productId={product.id} label={editor.duplicate} />
            </div>
          )}
          {state.status === "error" && (
            <p role="alert" className="text-destructive text-sm">
              {state.message}
            </p>
          )}
          {dirty && <span className="text-muted-foreground text-sm">{editor.unsaved}</span>}
          {imagesUploading && (
            <span className="text-muted-foreground text-sm">{editor.imagesUploading}</span>
          )}
          <span role="status" className={showSaved ? "text-muted-foreground text-sm" : "sr-only"}>
            {showSaved ? editor.saved : ""}
          </span>
          <Button
            type="submit"
            form={PRODUCT_FORM_ID}
            loading={isPending}
            disabled={!dirty || isPending || imagesUploading || created}
          >
            {saveLabel}
          </Button>
        </div>

        {hint !== null && (
          <p role="note" className="text-muted-foreground text-sm">
            {hint === "quantity" ? editor.trackingOnQuantityHint : editor.stockUnavailable}
          </p>
        )}

        <div className="grid gap-6 xl:grid-cols-3 [&>*]:min-w-0">
          <div className="flex flex-col gap-6 xl:col-span-2">
            <TitleDescriptionCard
              title={title}
              description={description}
              onTitleChange={setTitle}
              onDescriptionChange={setDescription}
              errors={errors}
              t={t}
            />
            <PageChangedContext.Provider value={compareLater}>
              <HoldCreateContext.Provider value={setImagesUploading}>
                {slots.media}
              </HoldCreateContext.Provider>
            </PageChangedContext.Provider>
            {showSingleVariantCards && (
              <>
                <PricingCard
                  initial={{
                    price:
                      variant === undefined
                        ? ""
                        : fromMinorUnits(variant.priceAmountMinor, currency),
                    compareAtPrice:
                      variant?.compareAtAmountMinor == null
                        ? ""
                        : fromMinorUnits(variant.compareAtAmountMinor, currency),
                    costPerItem:
                      variant?.costAmountMinor == null
                        ? ""
                        : fromMinorUnits(variant.costAmountMinor, currency),
                    currency,
                    taxable: variant?.taxable ?? true,
                  }}
                  errors={errors}
                  t={t}
                  locale={locale}
                />
                <InventoryCard
                  variant={variant}
                  stock={stock}
                  mode={mode}
                  errors={errors}
                  t={t}
                  drafts={drafts}
                  locale={locale}
                />
                <ShippingCard
                  requiresShipping={variant?.requiresShipping ?? true}
                  weightGrams={variant?.weightGrams ?? null}
                  weightUnit={weightUnit}
                  errors={errors}
                  t={t}
                />
              </>
            )}
            {mode === "edit" && product !== null ? (
              <VariantsCard
                key={variantsKey}
                product={product}
                stock={stock}
                t={t}
                locale={locale}
                errors={errors}
                onPlanChange={onPlanChange}
                onOptionCountChange={setOptionCount}
                weightUnit={weightUnit}
                drafts={drafts}
                chosenLocationId={chosenLocationId}
                onLocationChange={setChosenLocationId}
                onTrackingRequested={onTrackingRequested}
              />
            ) : (
              <Card>
                <CardContent className="text-muted-foreground py-6 text-sm">
                  {editor.optionsAfterCreate}
                </CardContent>
              </Card>
            )}
            <SeoCard
              title={title}
              description={description}
              seoTitle={product?.seoTitle ?? ""}
              seoDescription={product?.seoDescription ?? ""}
              handle={product?.slug ?? ""}
              isCreate={mode === "create"}
              errors={errors}
              t={t}
            />
          </div>

          <div className="flex flex-col gap-6">
            <StatusCard status={product?.status ?? "draft"} errors={errors} t={t} />
            <OrganizationCard
              productType={product?.productType ?? ""}
              brandId={product?.brandId ?? null}
              categoryIds={product?.categoryIds ?? []}
              tags={product?.tags ?? []}
              brands={brands}
              categories={categories}
              errors={errors}
              t={t}
            />
            {slots.dangerZone}
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * Duplicate: a small form of its own. It sits beside the editor's `<form>`, never inside it, so
 * making a copy does not submit (or lose) what is typed on the page.
 */
function DuplicateForm({
  productId,
  label,
}: {
  readonly productId: string;
  readonly label: string;
}) {
  const [state, formAction, isPending] = useActionState(duplicateProductAction, INITIAL_STATE);
  return (
    <form action={formAction} className="flex items-center gap-2">
      <WakeWhilePending pending={isPending} />
      <input type="hidden" name="productId" value={productId} />
      <Button type="submit" variant="outline" size="sm" loading={isPending} disabled={isPending}>
        <CopyIcon aria-hidden="true" />
        {label}
      </Button>
      {state.status === "error" && (
        <p role="alert" className="text-destructive text-xs">
          {state.message}
        </p>
      )}
    </form>
  );
}

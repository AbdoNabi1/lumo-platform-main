"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { MutationResult } from "@/lib/api/client";
import {
  newIdempotencyKey,
  toFormState,
  type FormState,
  type StockLineResult,
} from "@/lib/api/mutation";
import {
  addProductVariant,
  archiveProduct,
  assignProductCategories,
  attachProductMedia,
  createProduct,
  deleteProduct,
  detachProductMedia,
  fetchProduct,
  fetchProductInventory,
  publishProduct,
  removeProductVariant,
  reorderProductMedia,
  schedulePublishProduct,
  setProductBrand,
  setProductOptions,
  setProductSeo,
  setProductVariantImage,
  unlistProduct,
  unpublishProduct,
  updateProduct,
  updateProductVariant,
  type FetchProductResult,
  type InventoryPolicy,
  type ProductOptionDto,
  type ProductOptionInput,
  type ProductDetailDto,
  type ProductVariantDto,
} from "@/lib/api/products";
import { createBrand, fetchBrandsPage, type BrandDto } from "@/lib/api/brands";
import { updateMediaAlt, uploadProductImage, type UploadedImageDto } from "@/lib/api/media";
import { adjustStock, fetchWarehouses, receiveStock, registerWarehouse } from "@/lib/api/inventory";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import {
  PRODUCT_FIELD_NAMES,
  renameFieldErrors,
} from "@/components/products/editor/rename-field-errors";
import {
  fallbackHandle,
  generateProductSku,
  handleFromTitle,
  randomToken,
} from "@/lib/products/handles";
import { highestRole, readSession } from "@/lib/auth/session";
import { normalizeDigits, parseWholeQuantity } from "@/lib/digits";
import { classifyStockWrite, provesNoStockEffect } from "@/lib/inventory/stock-batch";
import { boundStockKey, MAX_STOCK_KEY_LENGTH } from "@/lib/products/stock-key";
import {
  asProductStatus,
  bulkTransition,
  canRunBulkTarget,
  productBulkPermissionsFor,
  validateBulkInput,
  type BulkAttempt,
  type BulkPreparation,
  type BulkProductOutcome,
  type BulkProductResult,
  type BulkProductTarget,
} from "@/lib/products/bulk-status";
import { toMinorUnits } from "@/lib/products/money";
import { encodeOpeningStock, type OpeningStockLine } from "@/lib/products/opening-stock";
import { toGrams } from "@/lib/products/weight";
import type { WeightUnit } from "@/lib/api/store-settings";
import type { Dictionary } from "@/messages/en";
import { resolveVendor, type VendorChoice } from "@/lib/products/vendor";
import {
  activeLocations,
  stockByVariant,
  stockChange,
  type StockLevelDto,
} from "@/lib/products/stock";
import {
  MAX_OPTIONS,
  planOptionChange,
  rowKey,
  type MatrixOperation,
  type OptionPlan,
} from "@/lib/products/variant-matrix";

/**
 * `apps/admin-web`'s product write actions (Phase 1 T1.3/T1.4, rebuilt by Plan 2C-2 around the
 * one-page editor). Every action: parses `FormData` itself (never trusts a hidden field for
 * anything the server must decide), mints one `Idempotency-Key` per API call, calls the typed
 * `lib/api/products.ts` function, and projects any non-`ok` outcome through `toFormState` — never
 * a raw error message.
 */

function stringField(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function stringFieldValues(formData: FormData, name: string): readonly string[] {
  return formData.getAll(name).map((value) => (typeof value === "string" ? value : ""));
}

function checkbox(formData: FormData, name: string): boolean {
  return formData.get(name) === "on";
}

function optionalText(formData: FormData, name: string): string | null {
  const value = stringField(formData, name).trim();
  return value.length === 0 ? null : value;
}

/** Blank → null; otherwise minor units, or `undefined` when the text is not a valid amount. */
function optionalMoney(
  formData: FormData,
  name: string,
  currency: string,
): number | null | undefined {
  const raw = stringField(formData, name).trim();
  if (raw.length === 0) return null;
  return toMinorUnits(raw, currency) ?? undefined;
}

/**
 * Blank → null; whole grams from a weight typed in the store's unit (`weightUnit`: kg, g, lb, oz —
 * Settings → General, posted as a hidden field). An unknown unit reads as grams. `undefined` when the
 * text is not a weight.
 */
function weightGramsOf(formData: FormData): number | null | undefined {
  const raw = stringField(formData, "weight").trim();
  if (raw.length === 0) return null;
  const submitted = stringField(formData, "weightUnit");
  const unit: WeightUnit =
    submitted === "kg" || submitted === "lb" || submitted === "oz" ? submitted : "g";
  return toGrams(raw, unit) ?? undefined;
}

function tagsOf(formData: FormData): string[] {
  return stringField(formData, "tags")
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

/** `optionName-<i>` / repeated `optionValue-<i>`; blank rows drop out, blank values are ignored. */
function parsePageOptions(formData: FormData): ProductOptionInput[] {
  const options: ProductOptionInput[] = [];
  for (let index = 0; index < MAX_OPTIONS; index += 1) {
    const name = stringField(formData, `optionName-${index}`).trim();
    const values = stringFieldValues(formData, `optionValue-${index}`)
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    if (name.length === 0 && values.length === 0) continue;
    options.push({ name, values });
  }
  return options;
}

function sameOptions(
  posted: readonly ProductOptionInput[],
  current: readonly ProductOptionDto[],
): boolean {
  return (
    posted.length === current.length &&
    posted.every((option, index) => {
      const other = current[index];
      return (
        other !== undefined &&
        option.name === other.name &&
        option.values.length === other.values.length &&
        option.values.every((value, position) => value === other.values[position])
      );
    })
  );
}

/**
 * Blank → null (no change); a whole number ≥ 0, Arabic-Indic and Eastern Arabic digits included
 * (the input already normalizes them; this is the second line of defence); otherwise `undefined`
 * (invalid).
 */
function optionalWholeNumber(formData: FormData, name: string): number | null | undefined {
  const raw = normalizeDigits(stringField(formData, name));
  if (raw.length === 0) return null;
  const value = parseWholeQuantity(raw);
  return value === "invalid" ? undefined : value;
}

/** The id the API echoes for a created record (`{ variantId }`, `{ warehouseId }`), if readable. */
function idOf(data: unknown, key: "variantId" | "warehouseId" | "id"): string | null {
  if (typeof data !== "object" || data === null) return null;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

type BrandsRead =
  | { readonly ok: true; readonly brands: readonly BrandDto[] }
  | { readonly ok: false; readonly result: MutationResult<unknown> };

/** The first page of brands: what a typed vendor is matched against (Plan 2C-4). */
async function readBrands(): Promise<BrandsRead> {
  const page = await fetchBrandsPage({ first: 100 });
  if (page.outcome === "ok") return { ok: true, brands: page.items };
  return {
    ok: false,
    result:
      page.outcome === "unauthorized"
        ? { outcome: "unauthorized" }
        : { outcome: "error", message: page.message },
  };
}

/**
 * What a typed vendor needs before the brand can be assigned: nothing for a blank vendor, a read of
 * the brands otherwise. Done before the first write, so an unreadable brand list changes nothing.
 */
async function chooseVendor(
  vendor: string,
): Promise<
  | { readonly ok: true; readonly choice: VendorChoice }
  | { readonly ok: false; readonly result: MutationResult<unknown> }
> {
  if (vendor.length === 0) return { ok: true, choice: { kind: "none" } };
  const read = await readBrands();
  if (!read.ok) return read;
  return { ok: true, choice: resolveVendor(vendor, read.brands) };
}

/**
 * The id of the brand a vendor names, creating it when it is new. A create that conflicts means
 * the slug exists under another spelling of the name: the brands are read once more and the one
 * with that slug is used; if none is listed the conflict is reported on the vendor field.
 */
async function brandIdFor(
  choice: Exclude<VendorChoice, { readonly kind: "none" }>,
): Promise<
  | { readonly ok: true; readonly brandId: string }
  | { readonly ok: false; readonly result: MutationResult<unknown> }
> {
  if (choice.kind === "existing") return { ok: true, brandId: choice.brandId };

  const created = await createBrand({ name: choice.name, slug: choice.slug }, newIdempotencyKey());
  if (created.outcome === "ok") {
    const brandId = idOf(created.data, "id");
    return brandId === null
      ? { ok: false, result: { outcome: "error", message: "The brand id was not returned" } }
      : { ok: true, brandId };
  }
  if (created.outcome !== "conflict") return { ok: false, result: created };

  const again = await readBrands();
  if (!again.ok) return again;
  const match = again.brands.find((brand) => brand.slug === choice.slug);
  if (match !== undefined) return { ok: true, brandId: match.id };
  return {
    ok: false,
    result: {
      outcome: "invalid",
      message: created.message,
      fields: [{ field: "vendor", message: created.message }],
    },
  };
}

async function localeDictionary() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  return dictionaryFor(isLocale(stored) ? stored : DEFAULT_LOCALE);
}

async function formErrorDictionary() {
  return (await localeDictionary()).formErrors;
}

function revalidateProduct(productId: string): void {
  revalidatePath("/products");
  revalidatePath(`/products/${productId}`);
}

/** A failed `fetchProduct` as the `MutationResult` `toFormState` understands. */
function fetchFailure(
  result: Exclude<FetchProductResult, { outcome: "ok" }>,
): MutationResult<unknown> {
  return result;
}

interface ParsedVariantFields {
  readonly sku: string;
  readonly priceAmountMinor: number;
  readonly compareAtAmountMinor: number | null;
  readonly costAmountMinor: number | null;
  readonly barcode: string | null;
  readonly weightGrams: number | null;
  readonly requiresShipping: boolean;
  readonly taxable: boolean;
  readonly tracksInventory: boolean;
  readonly inventoryPolicy: InventoryPolicy;
}

/** Reads the single-variant inputs; a bad amount or weight lands in `errors` and `values` is null. */
function parseVariantFields(
  formData: FormData,
  currency: string,
  t: Dictionary["formErrors"],
): { values: ParsedVariantFields | null; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const priceRaw = stringField(formData, "price").trim();
  const price = priceRaw.length === 0 ? undefined : (toMinorUnits(priceRaw, currency) ?? undefined);
  const compareAt = optionalMoney(formData, "compareAtPrice", currency);
  const cost = optionalMoney(formData, "costPerItem", currency);
  const weight = weightGramsOf(formData);
  if (price === undefined) errors["price"] = t.amount;
  if (compareAt === undefined) errors["compareAtPrice"] = t.amount;
  if (cost === undefined) errors["costPerItem"] = t.amount;
  if (weight === undefined) errors["weight"] = t.number;
  if (
    price === undefined ||
    compareAt === undefined ||
    cost === undefined ||
    weight === undefined
  ) {
    return { values: null, errors };
  }
  return {
    values: {
      sku: stringField(formData, "sku").trim(),
      priceAmountMinor: price,
      compareAtAmountMinor: compareAt,
      costAmountMinor: cost,
      barcode: optionalText(formData, "barcode"),
      weightGrams: weight,
      requiresShipping: checkbox(formData, "requiresShipping"),
      taxable: checkbox(formData, "taxable"),
      tracksInventory: checkbox(formData, "tracksInventory"),
      inventoryPolicy: checkbox(formData, "continueSelling") ? "continue" : "deny",
    },
    errors,
  };
}

const EDITABLE_STATUSES = ["published", "draft", "unlisted"] as const;
type EditableStatus = (typeof EDITABLE_STATUSES)[number];

function isEditableStatus(value: string): value is EditableStatus {
  return (EDITABLE_STATUSES as readonly string[]).includes(value);
}

/** The status call that moves a product to `target`, or null when nothing needs to change. */
function statusCall(
  productId: string,
  current: string,
  target: string,
): (() => Promise<MutationResult<unknown>>) | null {
  if (!isEditableStatus(current) || !isEditableStatus(target) || current === target) return null;
  if (target === "published") return () => publishProduct(productId, newIdempotencyKey());
  if (target === "unlisted") return () => unlistProduct(productId, newIdempotencyKey());
  return () => unpublishProduct(productId, newIdempotencyKey());
}

/** The inventory service's refusal to put on-hand below what orders already hold. */
const BELOW_COMMITTED = /below reserved/i;

const SEO_FIELD_NAMES: Readonly<Record<string, string>> = {
  title: "seoTitle",
  description: "seoDescription",
};

interface SaveStep {
  /** API field names → input names. A step that knows its inputs only at run time fills it then. */
  readonly names: Readonly<Record<string, string>>;
  readonly run: () => Promise<MutationResult<unknown>>;
  /** For steps that can write nothing, or part of their work: whether anything was saved. */
  readonly wroteSomething?: () => boolean;
  /** For steps that know better than `toFormState` what to say about their own failure. */
  readonly failure?: (result: MutationResult<unknown>) => FormState;
}

type OkPlan = Extract<OptionPlan, { readonly ok: true }>;

/**
 * Runs the planner's operations in order; every intermediate state is legal for the domain. Stops
 * at the first failure; what ran stays saved. `added` maps a new row's key to the id the API gave
 * it (`POST /variants` answers `{ productId, variantId }`).
 */
async function applyOptionPlan(
  productId: string,
  product: ProductDetailDto,
  operations: readonly MatrixOperation[],
): Promise<{
  readonly result: MutationResult<unknown>;
  readonly ran: boolean;
  readonly added: ReadonlyMap<string, string>;
}> {
  const added = new Map<string, string>();
  let ran = false;
  for (const operation of operations) {
    let result: MutationResult<unknown>;
    if (operation.kind === "remove") {
      result = await removeProductVariant(productId, operation.variantId, newIdempotencyKey());
    } else if (operation.kind === "setOptions") {
      result = await setProductOptions(productId, operation.options, newIdempotencyKey());
    } else if (operation.kind === "assign") {
      const variant = product.variants.find((candidate) => candidate.id === operation.variantId);
      if (variant === undefined) {
        result = { outcome: "not_found" };
      } else {
        result = await updateProductVariant(
          productId,
          variant.id,
          {
            sku: variant.sku,
            priceAmountMinor: variant.priceAmountMinor,
            currency: variant.currency,
            selection: operation.selection,
          },
          newIdempotencyKey(),
        );
      }
    } else {
      result = await addProductVariant(
        productId,
        {
          sku: operation.sku,
          priceAmountMinor: operation.priceAmountMinor,
          currency: operation.currency,
          selection: operation.selection,
        },
        newIdempotencyKey(),
      );
      if (result.outcome === "ok") {
        const variantId = idOf(result.data, "variantId");
        if (variantId !== null) added.set(rowKey(operation.selection), variantId);
      }
    }
    if (result.outcome !== "ok") return { result, ran, added };
    ran = true;
  }
  return { result: { outcome: "ok", data: null }, ran, added };
}

/**
 * One stock edit the merchant typed: the input it came from, which variant it is for, and the
 * location it goes to (`null` = the shop has no location yet; the first write registers one).
 */
interface StockEdit {
  readonly field: string;
  readonly desired: number;
  readonly variantId: () => string | null;
  readonly locationId: string | null;
  readonly key?: string;
  readonly retry?: boolean;
  /**
   * An unqualified retry whose original location is gone or cannot be recovered: nothing is written
   * for it (never a different location), and it stays in doubt for the merchant to review.
   */
  readonly lost?: boolean;
}

/**
 * The code of the location the first unqualified write registers, and the suffix of the idempotency key
 * of that setup: derived from the attempt token, so a replay of the attempt gets the SAME location back.
 */
const SHOP_LOCATION_CODE = "SHOP";
const SETUP_KEY_SUFFIX = ":location";
const setupKeyOf = (token: string): string => `${token}${SETUP_KEY_SUFFIX}`;

/** Marks a line refused because the location its attempt went to changed (shown in words, never raw). */
const STOCK_LOCATION_CHANGED = "The stock location changed since this quantity was sent";

/** A stock input as posted, before its location is checked. `posted` is the location id it names, if any. */
interface PostedStock {
  readonly field: string;
  readonly posted: string | null;
  /** A retry of an attempt that may already have been applied: its target must not be re-judged by today's list. */
  readonly retry?: boolean;
  /** The attempt token it was posted with, if any. */
  readonly key?: string;
}

type LocationOutcome =
  | {
      readonly ok: true;
      readonly byField: ReadonlyMap<string, string | null>;
      /** Fields of unqualified retries whose original location is gone or unknown: never written. */
      readonly lost: ReadonlySet<string>;
    }
  | { readonly ok: false; readonly result: MutationResult<unknown> }
  | { readonly ok: false; readonly fieldErrors: Record<string, string> };

/**
 * Plan 2B-3 — decides which location each stock input goes to, BEFORE anything is written. A posted
 * id must be an active location of this tenant (read from `fetchWarehouses`, never trusted). An
 * input that names none (a page rendered before the shop had a location) goes to the only active
 * location, or to `null` when there is none (the first write registers "Shop location"); with
 * several it is ambiguous and is refused rather than guessed.
 *
 * An unqualified RETRY is different: it is not a new intent, so today's default location is never used
 * for it. Its target is the location its first attempt registered, got back by replaying that setup
 * under the key derived from its token; if that cannot be recovered, or the location is no longer
 * active, the line is `lost` (refused and still in doubt) and nothing is written for it.
 */
async function resolveStockLocations(
  inputs: readonly PostedStock[],
  invalid: string,
  idField: (input: PostedStock) => string,
  shopLocationName = "",
): Promise<LocationOutcome> {
  const warehouses = await fetchWarehouses();
  if (warehouses.outcome !== "ok") return { ok: false, result: warehouses };
  const active = activeLocations(warehouses.items);
  const byField = new Map<string, string | null>();
  const lost = new Set<string>();
  const fieldErrors: Record<string, string> = {};

  // The location a token's first attempt registered. The setup is only replayed (or refused as a
  // duplicate) while a "SHOP" location exists; with none and no active location the attempt never got
  // as far as registering one, and the stock step registers it now, under the same key.
  const tokens = [
    ...new Set(
      inputs.flatMap((input) =>
        input.posted === null && input.retry === true && input.key !== undefined ? [input.key] : [],
      ),
    ),
  ].sort();
  const shopExists = warehouses.items.some((location) => location.code === SHOP_LOCATION_CODE);
  let recovered: string | null = null;
  if (tokens.length > 0 && shopExists) {
    for (const token of tokens) {
      const replayed = await registerWarehouse(
        { code: SHOP_LOCATION_CODE, name: shopLocationName },
        setupKeyOf(token),
      );
      if (replayed.outcome === "ok") {
        recovered = idOf(replayed.data, "warehouseId");
        if (recovered !== null) break;
      } else if (replayed.outcome !== "conflict") {
        return { ok: false, result: replayed };
      }
    }
  }
  for (const input of inputs) {
    if (input.posted === null && input.retry === true && input.key !== undefined) {
      if (recovered !== null) {
        byField.set(input.field, recovered);
        const known = warehouses.items.find((location) => location.id === recovered);
        if (known !== undefined && known.status !== "active") lost.add(input.field);
      } else if (!shopExists && active.length === 0) {
        byField.set(input.field, null);
      } else {
        byField.set(input.field, null);
        lost.add(input.field);
      }
      continue;
    }
    if (input.posted !== null) {
      // A retry replays its original request, so a location deactivated since is still where it goes:
      // the API answers from the stored reply or refuses it itself, never this list.
      if (
        active.some((location) => location.id === input.posted) ||
        (input.retry === true && warehouses.items.some((location) => location.id === input.posted))
      ) {
        byField.set(input.field, input.posted);
      } else {
        fieldErrors[idField(input)] = invalid;
      }
    } else if (active.length === 0) {
      byField.set(input.field, null);
    } else if (active.length === 1 && active[0] !== undefined) {
      byField.set(input.field, active[0].id);
    } else {
      fieldErrors[idField(input)] = invalid;
    }
  }
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  return { ok: true, byField, lost };
}

/** What happened to one typed quantity: written (or already right), or refused with a reason. */
interface StockLineOutcome {
  readonly field: string;
  readonly outcome: "saved" | "refused";
  readonly variantId: string | null;
  /** The location it went to; for the lone `available` of a shop with none, the one just registered. */
  readonly locationId: string | null;
  /** The available quantity the server holds for it: what was typed, once it is written or known. */
  readonly available?: number;
  /** Why it was refused. */
  readonly failure?: MutationResult<unknown>;
}

/**
 * Writes the typed quantities, each to its own location. Edits are what the merchant typed as
 * AVAILABLE; `stockChange` turns each into a receive or an adjust against that location's current
 * level. An edit with no location registers "Shop location" once, on the first write that needs it.
 *
 * Every edit is attempted: one refused quantity never stops the others (wave 3a-1), and each line
 * reports its own outcome so the page can keep exactly the ones that were not saved.
 */
async function applyStockEdits(
  productId: string,
  product: ProductDetailDto,
  edits: readonly StockEdit[],
  shopLocationName: string,
): Promise<{
  readonly result: MutationResult<unknown>;
  readonly wrote: boolean;
  readonly lines: readonly StockLineOutcome[];
}> {
  let wrote = false;
  const lines: StockLineOutcome[] = [];
  const failures: MutationResult<unknown>[] = [];
  const refuse = (
    edit: StockEdit,
    variantId: string | null,
    locationId: string | null,
    failure: MutationResult<unknown>,
  ): void => {
    failures.push(failure);
    lines.push({ field: edit.field, outcome: "refused", variantId, locationId, failure });
  };

  const levelsAt: Record<string, Record<string, StockLevelDto>> = {};
  if (edits.some((edit) => edit.locationId !== null)) {
    const inventory = await fetchProductInventory(productId);
    if (inventory.outcome !== "ok") {
      const failure: MutationResult<unknown> =
        inventory.outcome === "unauthorized"
          ? { outcome: "unauthorized" }
          : { outcome: "error", message: inventory.message };
      for (const edit of edits) refuse(edit, edit.variantId(), edit.locationId, failure);
      return { result: failure, wrote, lines };
    }
    for (const edit of edits) {
      const at = edit.locationId;
      if (at !== null && levelsAt[at] === undefined) {
        levelsAt[at] = stockByVariant(
          inventory.rows.filter((row) => row.warehouseId === at),
          product.variants,
        );
      }
    }
  }

  let shopWarehouseId: string | null = null;
  let shopFailure: MutationResult<unknown> | null = null;
  for (const edit of edits) {
    const variantId = edit.variantId();
    if (variantId === null) {
      refuse(edit, null, edit.locationId, {
        outcome: "error",
        message: "The variant id was not returned",
      });
      continue;
    }
    if (edit.lost === true) {
      // The location this attempt went to is gone or unknown: it stays in doubt, nothing is written.
      refuse(edit, variantId, edit.locationId, {
        outcome: "error",
        message: STOCK_LOCATION_CHANGED,
      });
      continue;
    }
    const current =
      edit.locationId === null ? null : (levelsAt[edit.locationId]?.[variantId] ?? null);
    const change =
      edit.key !== undefined
        ? { kind: "adjust" as const, available: edit.desired }
        : stockChange(edit.desired, current);
    if (change.kind === "invalid") {
      refuse(edit, variantId, edit.locationId, {
        outcome: "error",
        message: "The quantity is not a whole number",
      });
      continue;
    }
    if (change.kind === "none") {
      // The server already holds what was typed: nothing to write, and the line is settled.
      lines.push({
        field: edit.field,
        outcome: "saved",
        variantId,
        locationId: edit.locationId,
        available: edit.desired,
      });
      continue;
    }

    let warehouseId = edit.locationId;
    if (warehouseId === null) {
      if (shopFailure !== null) {
        refuse(edit, variantId, null, shopFailure);
        continue;
      }
      if (shopWarehouseId === null) {
        const registered = await registerWarehouse(
          { code: SHOP_LOCATION_CODE, name: shopLocationName },
          edit.key === undefined ? newIdempotencyKey() : setupKeyOf(edit.key),
        );
        if (registered.outcome !== "ok") {
          shopFailure = registered;
          refuse(edit, variantId, null, registered);
          continue;
        }
        wrote = true;
        shopWarehouseId = idOf(registered.data, "warehouseId");
        if (shopWarehouseId === null) {
          shopFailure = { outcome: "error", message: "The location id was not returned" };
          refuse(edit, variantId, null, shopFailure);
          continue;
        }
      }
      warehouseId = shopWarehouseId;
    }

    const result =
      change.kind === "receive"
        ? await receiveStock(
            { productId, variantId, warehouseId, quantity: change.quantity },
            newIdempotencyKey(),
          )
        : await adjustStock(
            { productId, variantId, warehouseId, available: change.available },
            edit.key === undefined
              ? newIdempotencyKey()
              : boundStockKey(edit.key, {
                  productId,
                  variantId,
                  warehouseId,
                  available: change.available,
                }),
          );
    if (result.outcome !== "ok") {
      refuse(edit, variantId, warehouseId, result);
      continue;
    }
    wrote = true;
    lines.push({
      field: edit.field,
      outcome: "saved",
      variantId,
      locationId: warehouseId,
      available: edit.desired,
    });
  }
  const result: MutationResult<unknown> = failures[0] ?? { outcome: "ok", data: null };
  return { result, wrote, lines };
}

/**
 * The single variant's posted quantities: one `available-<locationId>` per location the page showed,
 * or the lone `available` of a page rendered before the shop had a location. A malformed number is
 * returned as `undefined` so the caller can name the field.
 */
function singleStockInputs(formData: FormData): {
  readonly field: string;
  readonly posted: string | null;
  readonly value: number | null | undefined;
}[] {
  const inputs: {
    field: string;
    posted: string | null;
    value: number | null | undefined;
  }[] = [];
  for (const name of Array.from(formData.keys())) {
    const match = /^available-(.+)$/.exec(name);
    if (match?.[1] !== undefined) {
      inputs.push({ field: name, posted: match[1], value: optionalWholeNumber(formData, name) });
    }
  }
  if (formData.has("available")) {
    inputs.push({
      field: "available",
      posted: null,
      value: optionalWholeNumber(formData, "available"),
    });
  }
  return inputs;
}

/**
 * Plan 2C-2 / 2B-2 — the editor's single Save. Re-reads the product, then calls only the endpoints
 * whose values changed, in a fixed order (details → options → the variant's fields, or per-row
 * prices → stock → SEO → brand → categories → status), and stops at the first failure. Everything
 * before the failure stays saved (each call is idempotent), so the page revalidates to show it.
 *
 * Everything the server must decide is validated BEFORE the first write: the options, the rows
 * (a hidden key per row refuses a stale page rather than writing a price to the wrong size) and
 * every price and quantity.
 */
export async function saveProductAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const dictionary = await localeDictionary();
  const t = dictionary.formErrors;
  const editor = dictionary.productEditor;

  const productId = stringField(formData, "productId");
  if (productId.length === 0) return { status: "error", message: t.invalid, fieldErrors: {} };

  const fetched = await fetchProduct(productId);
  if (fetched.outcome !== "ok") return toFormState(fetchFailure(fetched), t);
  const product = fetched.product;

  const hasVariantFields = stringField(formData, "hasVariantFields") === "1";
  const currentVariant = hasVariantFields
    ? product.variants.find((variant) => variant.id === stringField(formData, "variantId"))
    : undefined;
  if (hasVariantFields && currentVariant === undefined) {
    return toFormState({ outcome: "not_found" }, t);
  }

  // Options: without the options section on the page they are unchanged.
  const optionsPresent = stringField(formData, "optionsPresent") === "1";
  const postedOptions = optionsPresent ? parsePageOptions(formData) : null;
  const nextOptions: readonly ProductOptionInput[] = postedOptions ?? product.options;
  const optionsChanged = postedOptions !== null && !sameOptions(postedOptions, product.options);
  // The single variant's own cards are on the page only while there are no options.
  const singleVariant = hasVariantFields && nextOptions.length === 0;
  const rowMode = optionsPresent && nextOptions.length > 0;

  const fieldErrors: Record<string, string> = {};
  const title = stringField(formData, "title").trim();
  if (title.length === 0) fieldErrors["title"] = t.invalid;

  const currency = stringField(formData, "currency").trim() || currentVariant?.currency || "EGP";
  const parsed = singleVariant ? parseVariantFields(formData, currency, t) : null;
  if (parsed !== null) Object.assign(fieldErrors, parsed.errors);
  const singleInputs = singleVariant ? singleStockInputs(formData) : [];
  for (const input of singleInputs) {
    if (input.value === undefined) fieldErrors[input.field] = t.invalid;
  }

  let plan: OkPlan | null = null;
  if (optionsPresent) {
    const planned = planOptionChange({
      productSku: product.sku,
      variants: product.variants,
      nextOptions,
    });
    if (!planned.ok) {
      return {
        status: "error",
        message:
          planned.reason === "too_many_variants" ? editor.tooManyVariants : editor.invalidOptions,
        fieldErrors: {},
      };
    }
    plan = planned;
  }

  // The rows: the page must be the one this server would render, then every number must parse.
  const rowCurrency = product.variants[0]?.currency ?? currency;
  const rowPrices: number[] = [];
  const rowAvailable: (number | null)[] = [];
  if (plan !== null && rowMode) {
    const postedKeys = Array.from(formData.keys()).filter((name) => /^row-\d+-key$/.test(name));
    const stale =
      postedKeys.length !== plan.rows.length ||
      plan.rows.some((row, index) => formData.get(`row-${index}-key`) !== rowKey(row.selection));
    if (stale) return { status: "error", message: editor.pageOutOfDate, fieldErrors: {} };

    plan.rows.forEach((_row, index) => {
      const price = toMinorUnits(stringField(formData, `row-${index}-price`), rowCurrency);
      if (price === null) fieldErrors[`row-${index}-price`] = t.amount;
      rowPrices.push(price ?? 0);
      const available = optionalWholeNumber(formData, `row-${index}-available`);
      if (available === undefined) fieldErrors[`row-${index}-available`] = t.invalid;
      rowAvailable.push(available ?? null);
    });
  }
  if (Object.keys(fieldErrors).length > 0) {
    return { status: "error", message: t.invalid, fieldErrors };
  }

  // Stock (Plan 2B-3): what was typed as AVAILABLE for the tracked variants, and the location each
  // quantity goes to — settled now, so a location that is not one of this shop's active ones stops
  // the save before the first write. The table edits the location in `stockLocationId`; the single
  // variant posts one `available-<locationId>` per location.
  const tableLocation = rowMode ? stringField(formData, "stockLocationId").trim() : "";
  const stockDrafts: (PostedStock & {
    readonly desired: number;
    readonly rowIndex: number | null;
  })[] = [];
  /** The attempt a field was posted with: its key, and whether an earlier send of it may have applied. */
  const attemptOf = (field: string): { readonly key?: string; readonly retry?: boolean } => {
    const key = stringField(formData, `stock-key-${field}`);
    return /^[a-zA-Z0-9-]+$/.test(key) && key.length <= MAX_STOCK_KEY_LENGTH
      ? { key, retry: stringField(formData, `stock-retry-${field}`) === "1" }
      : {};
  };
  if (rowMode) {
    rowAvailable.forEach((desired, index) => {
      const keptId = plan?.rows[index]?.variantId ?? null;
      const tracked =
        keptId === null ||
        (product.variants.find((variant) => variant.id === keptId)?.tracksInventory ?? true);
      if (desired !== null && tracked) {
        stockDrafts.push({
          field: `row-${index}-available`,
          posted: tableLocation === "" ? null : tableLocation,
          ...attemptOf(`row-${index}-available`),
          desired,
          rowIndex: index,
        });
      }
    });
  } else if (singleVariant && parsed?.values?.tracksInventory === true) {
    for (const input of singleInputs) {
      if (input.value !== null && input.value !== undefined) {
        stockDrafts.push({
          field: input.field,
          posted: input.posted,
          ...attemptOf(input.field),
          desired: input.value,
          rowIndex: null,
        });
      }
    }
  }
  let stockAt: ReadonlyMap<string, string | null> = new Map();
  let lostAt: ReadonlySet<string> = new Set();
  if (stockDrafts.length > 0) {
    const resolved = await resolveStockLocations(
      stockDrafts,
      t.invalid,
      (input) => (input.field.startsWith("row-") ? "stockLocationId" : input.field),
      editor.shopLocation,
    );
    if (!resolved.ok) {
      if ("result" in resolved) return toFormState(resolved.result, t);
      return { status: "error", message: t.invalid, fieldErrors: resolved.fieldErrors };
    }
    stockAt = resolved.byField;
    lostAt = resolved.lost;
  }

  // The vendor: a blank one that the editor flagged (`vendorKeep`: the product has a brand it could
  // not name) leaves the brand alone. Anything else is resolved now, so an unreadable brand list
  // stops the save before the first write.
  const vendor = stringField(formData, "vendor").trim();
  const keepBrand = vendor.length === 0 && stringField(formData, "vendorKeep") === "1";
  let vendorChoice: VendorChoice = { kind: "none" };
  if (!keepBrand) {
    const chosen = await chooseVendor(vendor);
    if (!chosen.ok) return toFormState(chosen.result, t);
    vendorChoice = chosen.choice;
  }

  // What the save will report for each quantity it was given. Every line starts as not attempted;
  // the stock step settles them, and a save that stops earlier leaves them so.
  const stockLines: StockLineResult[] = stockDrafts.map((draft) => {
    const row = draft.rowIndex === null ? undefined : plan?.rows[draft.rowIndex];
    return {
      field: draft.field,
      variantId: draft.rowIndex === null ? (currentVariant?.id ?? null) : (row?.variantId ?? null),
      rowKey: row === undefined ? null : rowKey(row.selection),
      locationId: stockAt.get(draft.field) ?? null,
      value: draft.desired,
      outcome: "notAttempted",
    };
  });
  /** The state with the per-line stock outcomes, when the save was given any quantities. */
  const reply = (state: FormState): FormState =>
    stockLines.length === 0 || state.status === "idle" ? state : { ...state, stock: stockLines };

  const steps: SaveStep[] = [];

  // 1. Details.
  const handle = stringField(formData, "handle").trim() || product.slug;
  const description = optionalText(formData, "description");
  const productType = optionalText(formData, "productType");
  const tags = tagsOf(formData);
  if (
    title !== product.name ||
    handle !== product.slug ||
    (description ?? "") !== (product.description ?? "") ||
    (productType ?? "") !== (product.productType ?? "") ||
    tags.join(",") !== product.tags.join(",")
  ) {
    steps.push({
      names: PRODUCT_FIELD_NAMES,
      run: () =>
        updateProduct(
          productId,
          { name: title, slug: handle, description, productType, tags },
          newIdempotencyKey(),
        ),
    });
  }

  // 2. Options: the planner's operations, in an order every step of which is legal.
  const optionRun = { ran: false, added: new Map<string, string>() };
  if (plan !== null && optionsChanged) {
    const operations = plan.operations;
    steps.push({
      names: {},
      wroteSomething: () => optionRun.ran,
      run: async () => {
        const outcome = await applyOptionPlan(productId, product, operations);
        optionRun.ran = outcome.ran;
        for (const [key, id] of outcome.added) optionRun.added.set(key, id);
        return outcome.result;
      },
    });
  }
  /** A row's variant: the one it keeps, or the one the add just created. */
  const variantIdOfRow = (index: number): string | null => {
    const row = plan?.rows[index];
    if (row === undefined) return null;
    return row.variantId ?? optionRun.added.get(rowKey(row.selection)) ?? null;
  };

  // 3. The single variant's fields, or each row's price.
  if (singleVariant && parsed !== null && parsed.values !== null && currentVariant !== undefined) {
    const values = parsed.values;
    const input = {
      sku: values.sku.length > 0 ? values.sku : currentVariant.sku,
      priceAmountMinor: values.priceAmountMinor,
      currency,
      compareAtAmountMinor: values.compareAtAmountMinor,
      costAmountMinor: values.costAmountMinor,
      barcode: values.barcode,
      weightGrams: values.weightGrams,
      requiresShipping: values.requiresShipping,
      taxable: values.taxable,
      tracksInventory: values.tracksInventory,
      inventoryPolicy: values.inventoryPolicy,
    };
    if (
      input.sku !== currentVariant.sku ||
      input.priceAmountMinor !== currentVariant.priceAmountMinor ||
      input.currency !== currentVariant.currency ||
      input.compareAtAmountMinor !== currentVariant.compareAtAmountMinor ||
      input.costAmountMinor !== currentVariant.costAmountMinor ||
      input.barcode !== currentVariant.barcode ||
      input.weightGrams !== currentVariant.weightGrams ||
      input.requiresShipping !== currentVariant.requiresShipping ||
      input.taxable !== currentVariant.taxable ||
      input.tracksInventory !== currentVariant.tracksInventory ||
      input.inventoryPolicy !== currentVariant.inventoryPolicy
    ) {
      steps.push({
        names: PRODUCT_FIELD_NAMES,
        run: () => updateProductVariant(productId, currentVariant.id, input, newIdempotencyKey()),
      });
    }
  }
  if (plan !== null && rowMode) {
    const rows = plan.rows;
    const operations = plan.operations;
    const priceEdits = rows.flatMap((row, index) => {
      const existing =
        row.variantId === null
          ? undefined
          : product.variants.find((variant) => variant.id === row.variantId);
      const created =
        existing !== undefined
          ? undefined
          : operations.find(
              (operation) =>
                operation.kind === "add" && rowKey(operation.selection) === rowKey(row.selection),
            );
      const source = existing ?? (created?.kind === "add" ? created : undefined);
      const price = rowPrices[index];
      if (source === undefined || price === undefined || price === source.priceAmountMinor) {
        return [];
      }
      return [{ index, price, sku: source.sku }];
    });
    if (priceEdits.length > 0) {
      const names: Record<string, string> = {};
      let wrote = false;
      steps.push({
        names,
        wroteSomething: () => wrote,
        run: async () => {
          for (const edit of priceEdits) {
            const variantId = variantIdOfRow(edit.index);
            if (variantId === null) {
              return { outcome: "error", message: "The variant id was not returned" };
            }
            const result = await updateProductVariant(
              productId,
              variantId,
              { sku: edit.sku, priceAmountMinor: edit.price, currency: rowCurrency },
              newIdempotencyKey(),
            );
            if (result.outcome !== "ok") {
              names["priceAmountMinor"] = `row-${edit.index}-price`;
              return result;
            }
            wrote = true;
          }
          return { outcome: "ok", data: null };
        },
      });
    }
  }

  // 4. Stock: the quantities settled above, each to its own location.
  const stockEdits: StockEdit[] = stockDrafts.flatMap((draft) => {
    const locationId = stockAt.get(draft.field) ?? null;
    const identity = attemptOf(draft.field);
    if (draft.rowIndex !== null) {
      const index = draft.rowIndex;
      return [
        {
          field: draft.field,
          ...identity,
          desired: draft.desired,
          variantId: () => variantIdOfRow(index),
          locationId,
          lost: lostAt.has(draft.field),
        },
      ];
    }
    if (currentVariant === undefined) return [];
    return [
      {
        field: draft.field,
        ...identity,
        desired: draft.desired,
        variantId: () => currentVariant.id,
        locationId,
        lost: lostAt.has(draft.field),
      },
    ];
  });
  if (stockEdits.length > 0) {
    let wrote = false;
    const refused = new Map<string, MutationResult<unknown>>();
    steps.push({
      names: {},
      wroteSomething: () => wrote,
      run: async () => {
        const outcome = await applyStockEdits(productId, product, stockEdits, editor.shopLocation);
        wrote = outcome.wrote;
        for (const line of outcome.lines) {
          const index = stockLines.findIndex((candidate) => candidate.field === line.field);
          const known = stockLines[index];
          if (known === undefined) continue;
          stockLines[index] = {
            ...known,
            variantId: line.variantId ?? known.variantId,
            locationId: line.locationId ?? known.locationId,
            outcome: line.outcome,
            ...(line.available === undefined ? {} : { available: line.available }),
            // Still in doubt: the reply was unclear, or this was a retry whose refusal does not
            // prove the earlier send did not apply (only the stock execution's own answer does).
            ...(line.failure !== undefined &&
            (classifyStockWrite(line.failure) === "unknown" ||
              (stockEdits.find((edit) => edit.field === line.field)?.retry === true &&
                !provesNoStockEffect(line.failure)))
              ? { unresolved: true }
              : {}),
          };
          if (line.failure !== undefined) refused.set(line.field, line.failure);
        }
        return outcome.result;
      },
      // A refused quantity is named on its own input, in the page's language and never in the
      // API's English; a business rule it broke is said in words the merchant can act on.
      failure: (result) => {
        const fieldErrors: Record<string, string> = {};
        for (const [field, failure] of refused) {
          fieldErrors[field] =
            failure.outcome === "conflict" && BELOW_COMMITTED.test(failure.message)
              ? `${editor.stockSaveFailed} ${editor.stockSaveBelowCommitted}`
              : failure.outcome === "error" && failure.message === STOCK_LOCATION_CHANGED
                ? editor.stockLocationChanged
                : editor.stockSaveFailed;
        }
        const message =
          result.outcome === "unauthorized"
            ? t.unauthorized
            : result.outcome === "forbidden"
              ? t.forbidden
              : editor.stockSaveFailed;
        return { status: "error", message, fieldErrors };
      },
    });
  }

  // 5. SEO.
  const seoTitle = optionalText(formData, "seoTitle");
  const seoDescription = optionalText(formData, "seoDescription");
  if (
    (seoTitle ?? "") !== (product.seoTitle ?? "") ||
    (seoDescription ?? "") !== (product.seoDescription ?? "")
  ) {
    steps.push({
      names: SEO_FIELD_NAMES,
      run: () =>
        setProductSeo(
          productId,
          { title: seoTitle ?? undefined, description: seoDescription ?? undefined },
          newIdempotencyKey(),
        ),
    });
  }

  // 6. Brand.
  if (!keepBrand) {
    if (vendorChoice.kind === "none") {
      if (product.brandId !== null) {
        steps.push({
          names: {},
          run: () => setProductBrand(productId, null, newIdempotencyKey()),
        });
      }
    } else if (vendorChoice.kind === "existing") {
      const { brandId } = vendorChoice;
      if (brandId !== product.brandId) {
        steps.push({
          names: {},
          run: () => setProductBrand(productId, brandId, newIdempotencyKey()),
        });
      }
    } else {
      const choice = vendorChoice;
      steps.push({
        names: {},
        run: async () => {
          const brand = await brandIdFor(choice);
          if (!brand.ok) return brand.result;
          return setProductBrand(productId, brand.brandId, newIdempotencyKey());
        },
      });
    }
  }

  // 7. Categories.
  const categoryIds = stringFieldValues(formData, "categoryIds").filter((id) => id.length > 0);
  if ([...categoryIds].sort().join(",") !== [...product.categoryIds].sort().join(",")) {
    steps.push({
      names: {},
      run: () => assignProductCategories(productId, categoryIds, newIdempotencyKey()),
    });
  }

  // 8. Status — last, so a publish never goes live ahead of the content that backs it. The select
  // is not rendered for archived/scheduled products, so `statusCall` ignores those.
  const moveStatus = statusCall(productId, product.status, stringField(formData, "status"));
  if (moveStatus !== null) steps.push({ names: {}, run: moveStatus });

  let savedSomething = false;
  for (const step of steps) {
    const result = await step.run();
    const wrote =
      step.wroteSomething === undefined ? result.outcome === "ok" : step.wroteSomething();
    if (result.outcome !== "ok") {
      revalidateProduct(productId);
      const state = step.failure?.(result) ?? renameFieldErrors(toFormState(result, t), step.names);
      if ((savedSomething || wrote) && state.status === "error") {
        return reply({ ...state, message: `${editor.partiallySaved} ${state.message}` });
      }
      return reply(state);
    }
    if (wrote) savedSomething = true;
  }

  revalidateProduct(productId);
  return reply({ status: "success" });
}

/**
 * Plan 2C-2 — creates a product from the same page. A blank handle and a blank SKU are generated
 * (the domain still requires them, G-98). Brand, categories, SEO and status follow the create; a
 * failure after the product exists still redirects to it, flagged `?saved=partial`.
 */
export async function createProductAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const dictionary = await localeDictionary();
  const t = dictionary.formErrors;

  const fieldErrors: Record<string, string> = {};
  const title = stringField(formData, "title").trim();
  if (title.length === 0) fieldErrors["title"] = t.invalid;
  const currency = stringField(formData, "currency").trim();
  if (currency.length === 0) fieldErrors["currency"] = t.invalid;
  const parsed = parseVariantFields(formData, currency, t);
  Object.assign(fieldErrors, parsed.errors);
  const openingInputs = singleStockInputs(formData);
  for (const input of openingInputs) {
    if (input.value === undefined) fieldErrors[input.field] = t.invalid;
  }
  if (Object.keys(fieldErrors).length > 0 || parsed.values === null) {
    return { status: "error", message: t.invalid, fieldErrors };
  }
  const values = parsed.values;

  // The opening quantities (Plan 2B-3), each to its location — settled before the product exists.
  const openingDrafts = values.tracksInventory
    ? openingInputs.flatMap((input) =>
        input.value === null || input.value === undefined
          ? []
          : [{ field: input.field, posted: input.posted, desired: input.value }],
      )
    : [];
  let openingAt: ReadonlyMap<string, string | null> = new Map();
  if (openingDrafts.length > 0) {
    const resolved = await resolveStockLocations(openingDrafts, t.invalid, (input) => input.field);
    if (!resolved.ok) {
      if ("result" in resolved) return toFormState(resolved.result, t);
      return { status: "error", message: t.invalid, fieldErrors: resolved.fieldErrors };
    }
    openingAt = resolved.byField;
  }

  // Resolved before the product exists: an unreadable brand list creates nothing.
  const chosen = await chooseVendor(stringField(formData, "vendor").trim());
  if (!chosen.ok) return toFormState(chosen.result, t);
  const vendorChoice = chosen.choice;

  const typedHandle = stringField(formData, "handle").trim();
  const handleWasGenerated = typedHandle.length === 0;
  let handle = typedHandle || handleFromTitle(title) || fallbackHandle();
  const productSku = generateProductSku();
  const description = optionalText(formData, "description");
  const productType = optionalText(formData, "productType");
  const tags = tagsOf(formData);

  const inputFor = (slug: string) => ({
    sku: productSku,
    name: title,
    slug,
    description,
    productType,
    tags,
    variants: [
      {
        sku: values.sku.length > 0 ? values.sku : `${productSku}-1`,
        priceAmountMinor: values.priceAmountMinor,
        currency,
        compareAtAmountMinor: values.compareAtAmountMinor,
        costAmountMinor: values.costAmountMinor,
        barcode: values.barcode,
        weightGrams: values.weightGrams,
        requiresShipping: values.requiresShipping,
        taxable: values.taxable,
        tracksInventory: values.tracksInventory,
        inventoryPolicy: values.inventoryPolicy,
      },
    ],
  });

  let result = await createProduct(inputFor(handle), newIdempotencyKey());
  if (result.outcome === "conflict" && handleWasGenerated) {
    handle = `${handle}-${randomToken(4)}`;
    result = await createProduct(inputFor(handle), newIdempotencyKey());
  }
  if (result.outcome === "conflict") {
    return {
      status: "error",
      message: result.message,
      fieldErrors: handleWasGenerated ? {} : { handle: result.message },
    };
  }
  if (result.outcome !== "ok") {
    return renameFieldErrors(toFormState(result, t), PRODUCT_FIELD_NAMES);
  }

  const id = result.data.id;
  if (id.length === 0) {
    revalidatePath("/products");
    if (formData.get("clientRedirect") === "1")
      return { status: "success", redirectTo: "/products" };
    redirect("/products");
  }

  const followUps: (() => Promise<MutationResult<unknown>>)[] = [];
  // The opening quantities that were not written, by the location each was meant for: the product
  // exists by then, so they travel to its page to be shown on their own inputs, never retried.
  let unwritten: readonly OpeningStockLine[] = [];
  const unwrittenAt = (draft: (typeof openingDrafts)[number]): OpeningStockLine => ({
    locationId: openingAt.get(draft.field) ?? null,
    quantity: draft.desired,
  });
  // The opening quantity goes first, like the stock step of a save. The create answers with the
  // product aggregate, so the new variant's id is read back with one fetch.
  if (openingDrafts.length > 0) {
    followUps.push(async () => {
      const created = await fetchProduct(id);
      if (created.outcome !== "ok") {
        unwritten = openingDrafts.map(unwrittenAt);
        return fetchFailure(created);
      }
      const variantId = created.product.variants[0]?.id ?? null;
      const outcome = await applyStockEdits(
        id,
        created.product,
        openingDrafts.map((draft) => ({
          field: draft.field,
          desired: draft.desired,
          variantId: () => variantId,
          locationId: openingAt.get(draft.field) ?? null,
        })),
        dictionary.productEditor.shopLocation,
      );
      unwritten = outcome.lines.flatMap((line) => {
        const draft = openingDrafts.find((candidate) => candidate.field === line.field);
        if (line.outcome !== "refused" || draft === undefined) return [];
        return [
          { locationId: line.locationId ?? unwrittenAt(draft).locationId, quantity: draft.desired },
        ];
      });
      return outcome.result;
    });
  }
  const seoTitle = optionalText(formData, "seoTitle");
  const seoDescription = optionalText(formData, "seoDescription");
  if (seoTitle !== null || seoDescription !== null) {
    followUps.push(() =>
      setProductSeo(
        id,
        { title: seoTitle ?? undefined, description: seoDescription ?? undefined },
        newIdempotencyKey(),
      ),
    );
  }
  if (vendorChoice.kind !== "none") {
    const choice = vendorChoice;
    followUps.push(async () => {
      const brand = await brandIdFor(choice);
      if (!brand.ok) return brand.result;
      return setProductBrand(id, brand.brandId, newIdempotencyKey());
    });
  }
  const categoryIds = stringFieldValues(formData, "categoryIds").filter((c) => c.length > 0);
  if (categoryIds.length > 0) {
    followUps.push(() => assignProductCategories(id, categoryIds, newIdempotencyKey()));
  }
  // Plan 2C-3: pictures uploaded before the product existed (hidden `mediaAssetId` inputs, in the
  // merchant's order) are attached now. The first one becomes the featured image.
  const uploadedIds = stringFieldValues(formData, "mediaAssetId").filter((v) => v.length > 0);
  if (uploadedIds.length > 0) followUps.push(() => attachInOrder(id, uploadedIds));
  const moveStatus = statusCall(id, "draft", stringField(formData, "status"));
  if (moveStatus !== null) followUps.push(moveStatus);

  let partial = false;
  for (const run of followUps) {
    const followUp = await run();
    if (followUp.outcome !== "ok") {
      partial = true;
      break;
    }
  }

  revalidatePath("/products");
  const unwrittenParam =
    unwritten.length === 0 ? "" : `&stock=${encodeURIComponent(encodeOpeningStock(unwritten))}`;
  const target = partial ? `/products/${id}?saved=partial${unwrittenParam}` : `/products/${id}`;
  if (formData.get("clientRedirect") === "1") {
    return {
      status: "success",
      redirectTo: target,
      ...(partial ? { partial: true as const } : {}),
    };
  }
  redirect(target);
}

/** What a copy keeps of a variant: every attribute but its SKU (made fresh) and its stock. */
function attributesOf(variant: ProductVariantDto) {
  return {
    compareAtAmountMinor: variant.compareAtAmountMinor,
    costAmountMinor: variant.costAmountMinor,
    barcode: variant.barcode,
    weightGrams: variant.weightGrams,
    requiresShipping: variant.requiresShipping,
    taxable: variant.taxable,
    tracksInventory: variant.tracksInventory,
    inventoryPolicy: variant.inventoryPolicy,
  };
}

/**
 * Plan 2C-4 — "Duplicate": a draft copy of a product, as Shopify makes one. Re-reads the original,
 * creates the copy from its first variant with a fresh product SKU and variant SKU (a taken
 * `-copy` handle retries once with a random suffix), then follows up the way `createProductAction`
 * does: the options and every variant's price and attributes (through the same option planner and
 * `applyOptionPlan` a save uses), brand, categories, SEO and media. Stock is not copied. A failure
 * after the copy exists still redirects to it, flagged `?saved=partial`.
 */
export async function duplicateProductAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const dictionary = await localeDictionary();
  const t = dictionary.formErrors;

  const productId = stringField(formData, "productId");
  if (productId.length === 0) return { status: "error", message: t.invalid, fieldErrors: {} };

  const fetched = await fetchProduct(productId);
  if (fetched.outcome !== "ok") return toFormState(fetchFailure(fetched), t);
  const source = fetched.product;
  const first = source.variants[0];
  if (first === undefined) return { status: "error", message: t.invalid, fieldErrors: {} };

  const productSku = generateProductSku();
  const inputFor = (slug: string) => ({
    sku: productSku,
    name: dictionary.productEditor.copyOf.replace("{name}", source.name),
    slug,
    description: source.description,
    productType: source.productType,
    tags: [...source.tags],
    variants: [
      {
        sku: `${productSku}-1`,
        priceAmountMinor: first.priceAmountMinor,
        currency: first.currency,
        ...attributesOf(first),
      },
    ],
  });

  let result = await createProduct(inputFor(`${source.slug}-copy`), newIdempotencyKey());
  if (result.outcome === "conflict") {
    result = await createProduct(
      inputFor(`${source.slug}-copy-${randomToken(4)}`),
      newIdempotencyKey(),
    );
  }
  if (result.outcome !== "ok") return toFormState(result, t);

  const id = result.data.id;
  if (id.length === 0) {
    revalidatePath("/products");
    redirect("/products");
  }

  const followUps: (() => Promise<MutationResult<unknown>>)[] = [];
  if (source.options.length > 0) {
    followUps.push(async () => {
      const created = await fetchProduct(id);
      if (created.outcome !== "ok") return fetchFailure(created);
      const copy = created.product;
      const planned = planOptionChange({
        productSku: copy.sku,
        variants: copy.variants,
        nextOptions: source.options,
      });
      if (!planned.ok) return { outcome: "error", message: "The options could not be copied" };
      const applied = await applyOptionPlan(id, copy, planned.operations);
      if (applied.result.outcome !== "ok") return applied.result;

      for (const row of planned.rows) {
        const key = rowKey(row.selection);
        const original = source.variants.find((variant) => rowKey(variant.selection) === key);
        const kept =
          row.variantId === null
            ? undefined
            : copy.variants.find((variant) => variant.id === row.variantId);
        const added = planned.operations.find(
          (operation) => operation.kind === "add" && rowKey(operation.selection) === key,
        );
        const variantId = row.variantId ?? applied.added.get(key);
        const sku = kept?.sku ?? (added?.kind === "add" ? added.sku : undefined);
        if (original === undefined || variantId === undefined || sku === undefined) {
          return { outcome: "error", message: "The variant id was not returned" };
        }
        const priced = await updateProductVariant(
          id,
          variantId,
          {
            sku,
            priceAmountMinor: original.priceAmountMinor,
            currency: original.currency,
            ...attributesOf(original),
          },
          newIdempotencyKey(),
        );
        if (priced.outcome !== "ok") return priced;
      }
      return { outcome: "ok", data: null };
    });
  }
  if (source.brandId !== null) {
    const brandId = source.brandId;
    followUps.push(() => setProductBrand(id, brandId, newIdempotencyKey()));
  }
  if (source.categoryIds.length > 0) {
    followUps.push(() => assignProductCategories(id, source.categoryIds, newIdempotencyKey()));
  }
  if (source.seoTitle !== null || source.seoDescription !== null) {
    followUps.push(() =>
      setProductSeo(
        id,
        { title: source.seoTitle ?? undefined, description: source.seoDescription ?? undefined },
        newIdempotencyKey(),
      ),
    );
  }
  if (source.mediaAssetIds.length > 0) {
    followUps.push(async () => {
      for (const assetId of source.mediaAssetIds) {
        const attached = await attachProductMedia(id, assetId, newIdempotencyKey());
        if (attached.outcome !== "ok") return attached;
      }
      return { outcome: "ok", data: null };
    });
  }

  let partial = false;
  for (const run of followUps) {
    const followUp = await run();
    if (followUp.outcome !== "ok") {
      partial = true;
      break;
    }
  }

  revalidatePath("/products");
  redirect(partial ? `/products/${id}?saved=partial` : `/products/${id}`);
}

/** Plan 2C-2 — the variant dialog: the full attribute set for one variant, in its own currency. */
export async function updateVariantDetailsAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();

  const productId = stringField(formData, "productId");
  const variantId = stringField(formData, "variantId");
  if (productId.length === 0 || variantId.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }

  const fetched = await fetchProduct(productId);
  if (fetched.outcome !== "ok") return toFormState(fetchFailure(fetched), t);
  const variant = fetched.product.variants.find((candidate) => candidate.id === variantId);
  if (variant === undefined) return toFormState({ outcome: "not_found" }, t);

  const parsed = parseVariantFields(formData, variant.currency, t);
  if (parsed.values === null) {
    return { status: "error", message: t.invalid, fieldErrors: parsed.errors };
  }
  const values = parsed.values;

  const result = await updateProductVariant(
    productId,
    variant.id,
    {
      sku: values.sku.length > 0 ? values.sku : variant.sku,
      priceAmountMinor: values.priceAmountMinor,
      currency: variant.currency,
      compareAtAmountMinor: values.compareAtAmountMinor,
      costAmountMinor: values.costAmountMinor,
      barcode: values.barcode,
      weightGrams: values.weightGrams,
      requiresShipping: values.requiresShipping,
      taxable: values.taxable,
      tracksInventory: values.tracksInventory,
      inventoryPolicy: values.inventoryPolicy,
    },
    newIdempotencyKey(),
  );
  if (result.outcome === "ok") {
    revalidateProduct(productId);
    return { status: "success" };
  }
  return renameFieldErrors(toFormState(result, t), PRODUCT_FIELD_NAMES);
}

export async function schedulePublishProductAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const scheduledAt = stringField(formData, "scheduledAt");
  if (productId.length === 0 || scheduledAt.length === 0) {
    return {
      status: "error",
      message: t.invalid,
      fieldErrors: scheduledAt.length === 0 ? { scheduledAt: t.invalid } : {},
    };
  }

  const result = await schedulePublishProduct(productId, { scheduledAt }, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidatePath("/products");
    revalidatePath(`/products/${productId}`);
    return { status: "success" };
  }
  return toFormState(result, t);
}

export async function archiveProductAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  if (productId.length === 0) return { status: "error", message: t.invalid, fieldErrors: {} };

  const result = await archiveProduct(productId, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidatePath("/products");
    revalidatePath(`/products/${productId}`);
    return { status: "success" };
  }
  return toFormState(result, t);
}

type BulkCopy = Dictionary["productsList"]["bulk"];

async function bulkProductCopy(): Promise<BulkCopy> {
  return (await localeDictionary()).productsList.bulk;
}

/** The localized reason for a write that is known to have changed nothing. Display only: the CLASS comes from the outcome/code. */
function bulkRefusal(result: MutationResult<unknown>, copy: BulkCopy): string {
  switch (result.outcome) {
    case "unauthorized":
      return copy.reasons.unauthorized;
    case "forbidden":
      return copy.reasons.forbidden;
    case "not_found":
      return copy.reasons.notFound;
    case "invalid":
      return copy.reasons.invalid;
    case "conflict":
      return copy.reasons.blocked;
    case "ok":
    case "error":
      return copy.reasons.unknown;
  }
}

/** One product of a bulk run: read its CURRENT status, then take the one lifecycle call the matrix allows. */
async function applyBulkStatus(
  id: string,
  target: BulkProductTarget,
  copy: BulkCopy,
  attempt?: BulkAttempt,
): Promise<BulkProductOutcome> {
  const unresolved = (): BulkProductOutcome => ({
    id,
    outcome: "unknown",
    message: copy.reasons.unknown,
  });
  const refused = (message: string): BulkProductOutcome => ({ id, outcome: "refused", message });

  let from = attempt?.from;
  if (from === undefined) {
    let read: FetchProductResult;
    try {
      read = await fetchProduct(id);
    } catch {
      return unresolved();
    }
    if (read.outcome === "error") return unresolved();
    if (read.outcome === "not_found") return refused(copy.reasons.notFound);
    if (read.outcome === "unauthorized") return refused(copy.reasons.unauthorized);
    from = asProductStatus(read.product.status);
  }
  if (from === undefined) return refused(copy.reasons.invalid);
  const transition = bulkTransition(from, target);
  if (transition === "noop") return { id, outcome: "noop" };
  if (transition === "unsupported") {
    return refused(
      from === "scheduled"
        ? copy.reasons.scheduledDraftUnavailable
        : copy.reasons.restoreUnavailable,
    );
  }

  let result: MutationResult<unknown>;
  try {
    const key = attempt?.key ?? newIdempotencyKey();
    result =
      transition === "publish"
        ? await publishProduct(id, key)
        : transition === "unpublish"
          ? await unpublishProduct(id, key)
          : await archiveProduct(id, key);
  } catch {
    return unresolved();
  }
  const kind = classifyStockWrite(result);
  if (kind === "saved") return { id, outcome: "saved", from, to: target };
  if (kind === "refused") {
    return {
      id,
      outcome: "refused",
      message: bulkRefusal(result, copy),
      provesNoEffect: provesNoStockEffect(result),
    };
  }
  return unresolved();
}

/**
 * Products list → Set as active / Set as draft / Archive over the selection (Wave 3a-2 T7). The input is
 * untrusted, so it is validated by hand (de-duplicated, capped at 50) before anything runs; the session role
 * is checked BEFORE even a no-op is reported; each product's status is read here, never taken from the
 * browser; and `/products` plus every touched `/products/<id>` is revalidated after the calls, whatever they
 * returned. One result per product: only `saved` and `noop` ever leave the merchant's selection.
 */
export async function prepareBulkProductStatusAction(input: unknown): Promise<BulkPreparation> {
  const copy = await bulkProductCopy();
  const checked = validateBulkInput(input);
  if (!checked.ok || checked.value.attempts !== undefined)
    return { status: "invalid", message: copy.server.invalid };
  const { ids, target } = checked.value;
  const session = await readSession();
  if (!canRunBulkTarget(productBulkPermissionsFor(highestRole(session?.roles ?? [])), target)) {
    return { status: "forbidden", message: copy.server.forbidden };
  }
  const attempts: BulkAttempt[] = [];
  const results: BulkProductOutcome[] = [];
  for (const id of ids) {
    try {
      const read = await fetchProduct(id);
      if (read.outcome === "error") {
        results.push({ id, outcome: "unknown", message: copy.reasons.unknown });
        continue;
      }
      if (read.outcome !== "ok") {
        results.push({
          id,
          outcome: "refused",
          message: read.outcome === "not_found" ? copy.reasons.notFound : copy.reasons.unauthorized,
        });
        continue;
      }
      const from = asProductStatus(read.product.status);
      if (from === undefined) {
        results.push({ id, outcome: "refused", message: copy.reasons.invalid });
        continue;
      }
      const transition = bulkTransition(from, target);
      if (transition === "noop") {
        results.push({ id, outcome: "noop" });
        continue;
      }
      if (transition === "unsupported") {
        results.push({
          id,
          outcome: "refused",
          message:
            from === "scheduled"
              ? copy.reasons.scheduledDraftUnavailable
              : copy.reasons.restoreUnavailable,
        });
        continue;
      }
      attempts.push({ id, from, transition, key: newIdempotencyKey() });
    } catch {
      results.push({ id, outcome: "unknown", message: copy.reasons.unknown });
    }
  }
  return { status: "ok", attempts, results };
}

export async function runBulkProductStatusAction(input: unknown): Promise<BulkProductResult> {
  const copy = await bulkProductCopy();
  const checked = validateBulkInput(input);
  if (!checked.ok) return { status: "invalid", message: copy.server.invalid };

  const { target, ids } = checked.value;
  const session = await readSession();
  const permissions = productBulkPermissionsFor(highestRole(session?.roles ?? []));
  if (!canRunBulkTarget(permissions, target)) {
    return { status: "forbidden", message: copy.server.forbidden };
  }

  const results: BulkProductOutcome[] = [];
  try {
    for (const id of ids)
      results.push(
        await applyBulkStatus(
          id,
          target,
          copy,
          checked.value.attempts?.find((item) => item.id === id),
        ),
      );
  } finally {
    revalidatePath("/products");
    for (const id of ids) revalidatePath(`/products/${id}`);
  }
  return { status: "ok", results };
}

/** Soft-deletes the product then navigates away — the detail page it deleted no longer applies. */
export async function deleteProductAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  if (productId.length === 0) return { status: "error", message: t.invalid, fieldErrors: {} };

  const result = await deleteProduct(productId, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidatePath("/products");
    redirect("/products");
  }
  return toFormState(result, t);
}

export async function removeProductVariantAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const variantId = stringField(formData, "variantId");
  if (productId.length === 0 || variantId.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }

  const result = await removeProductVariant(productId, variantId, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidatePath("/products");
    revalidatePath(`/products/${productId}`);
    return { status: "success" };
  }
  return toFormState(result, t);
}

/** Attaches each asset in order, one call each, stopping at the first failure. */
async function attachInOrder(
  productId: string,
  assetIds: readonly string[],
): Promise<MutationResult<unknown>> {
  let last: MutationResult<unknown> = { outcome: "ok", data: {} };
  for (const assetId of assetIds) {
    last = await attachProductMedia(productId, assetId, newIdempotencyKey());
    if (last.outcome !== "ok") return last;
  }
  return last;
}

/** Plan 2C-3: attaches every posted `assetId`, in the posted order (an upload batch lands in one call). */
export async function attachProductMediaAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const assetIds = stringFieldValues(formData, "assetId").filter((id) => id.length > 0);
  if (productId.length === 0 || assetIds.length === 0) {
    return {
      status: "error",
      message: t.invalid,
      fieldErrors: assetIds.length === 0 ? { assetId: t.invalid } : {},
    };
  }

  const result = await attachInOrder(productId, assetIds);
  if (result.outcome === "ok") {
    revalidatePath("/products");
    revalidatePath(`/products/${productId}`);
    return { status: "success" };
  }
  return toFormState(result, t);
}

/** Detaches every posted `assetId` (one for a tile's Delete, several for the selection bar). */
export async function detachProductMediaAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const assetIds = stringFieldValues(formData, "assetId").filter((id) => id.length > 0);
  if (productId.length === 0 || assetIds.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }

  for (const assetId of assetIds) {
    const result = await detachProductMedia(productId, assetId, newIdempotencyKey());
    if (result.outcome !== "ok") return toFormState(result, t);
  }
  revalidatePath("/products");
  revalidatePath(`/products/${productId}`);
  return { status: "success" };
}

/** Full reorder — `assetIds` arrives as one repeated hidden field, already in the new order. */
export async function reorderProductMediaAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const assetIds = stringFieldValues(formData, "assetIds");
  if (productId.length === 0 || assetIds.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }

  const result = await reorderProductMedia(productId, assetIds, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidatePath("/products");
    revalidatePath(`/products/${productId}`);
    return { status: "success" };
  }
  return toFormState(result, t);
}

/** What the media card reads back from one upload. `reason` is a stable key; the card words it. */
export type UploadImageState =
  | { readonly status: "ok"; readonly image: UploadedImageDto }
  | {
      readonly status: "error";
      readonly reason: "too_large" | "unsupported" | "unavailable" | "failed";
    };

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/**
 * Plan 2C-3 — uploads ONE image (the card sends them two at a time). The browser has already scaled and
 * re-encoded it; this forwards the bytes to the runtime, which checks them again (magic bytes, 8 MB,
 * never SVG). Called directly by the card, not through a form, so it returns a value instead of a
 * `FormState`.
 */
export async function uploadProductImageAction(formData: FormData): Promise<UploadImageState> {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { status: "error", reason: "unsupported" };
  if (file.size > MAX_UPLOAD_BYTES) return { status: "error", reason: "too_large" };

  const result = await uploadProductImage({
    bytes: new Uint8Array(await file.arrayBuffer()),
    contentType: file.type,
    fileName: file.name,
    idempotencyKey: newIdempotencyKey(),
  });
  switch (result.outcome) {
    case "ok":
      return { status: "ok", image: result.image };
    case "unavailable":
      return { status: "error", reason: "unavailable" };
    case "too_large":
      return { status: "error", reason: "too_large" };
    case "unsupported":
      return { status: "error", reason: "unsupported" };
    default:
      return { status: "error", reason: "failed" };
  }
}

/** Plan 2C-3 — sets or clears one image's alt text. Works before a product exists (no `productId`). */
export async function updateMediaAltAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const mediaId = stringField(formData, "mediaId");
  if (mediaId.length === 0) return { status: "error", message: t.invalid, fieldErrors: {} };

  const alt = stringField(formData, "alt").trim();
  const result = await updateMediaAlt(mediaId, alt.length === 0 ? null : alt, newIdempotencyKey());
  if (result.outcome === "ok") {
    const productId = stringField(formData, "productId");
    if (productId.length > 0) revalidatePath(`/products/${productId}`);
    return { status: "success" };
  }
  return toFormState(result, t);
}

/** Plan 2C-3 — the variant's image; a blank `mediaId` is the "None" choice. */
export async function setVariantImageAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const variantId = stringField(formData, "variantId");
  if (productId.length === 0 || variantId.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }

  const mediaId = stringField(formData, "mediaId");
  const result = await setProductVariantImage(
    productId,
    variantId,
    mediaId.length === 0 ? null : mediaId,
    newIdempotencyKey(),
  );
  if (result.outcome === "ok") {
    revalidatePath(`/products/${productId}`);
    return { status: "success" };
  }
  return toFormState(result, t);
}

"use client";

import {
  startTransition,
  useActionState,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  Label,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@platform/ui";
import { removeProductVariantAction, updateVariantDetailsAction } from "@/app/products/actions";
import type { FormState } from "@/lib/api/mutation";
import type { ProductDetailDto, ProductVariantDto } from "@/lib/api/products";
import type { WeightUnit } from "@/lib/api/store-settings";
import { normalizeDigits, WHOLE_QUANTITY_PATTERN } from "@/lib/digits";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { fromMinorUnits } from "@/lib/products/money";
import type { StockView } from "@/lib/products/stock";
import { planOptionChange, rowKey, type MatrixOption } from "@/lib/products/variant-matrix";
import type { Dictionary } from "@/messages/en";
import { Switch } from "./controls";
import { PRODUCT_FORM_ID } from "./field";
import { InventoryBody } from "./inventory-card";
import { OptionsEditor } from "./options-editor";
import { PricingFields } from "./pricing-card";
import { VariantImagePicker } from "./variant-image-picker";
import { ShippingBody } from "./shipping-card";
import {
  parseStockIdentity,
  stockIdentity,
  useStockDrafts,
  type StockDrafts,
} from "./stock-drafts";

const INITIAL_STATE: FormState = { status: "idle" };
const NO_ERRORS: Readonly<Record<string, string>> = {};

/** "Red / L" — the variant's values in option order, or "Default" for a plain variant. */
function variantTitle(
  product: ProductDetailDto,
  variant: ProductVariantDto,
  t: Dictionary,
): string {
  if (variant.selection === null) return t.productEditor.defaultVariant;
  const parts = product.options
    .map((option) => variant.selection?.[option.name])
    .filter((value): value is string => value !== undefined);
  return parts.length > 0 ? parts.join(" / ") : t.productEditor.defaultVariant;
}

/**
 * Plan 2B-2 — options and variants, as in Shopify. The options editor and the table both join the
 * page form, so the page's one Save carries them. The table is derived live with the same
 * `planOptionChange` the server action runs: one row per resulting variant, in combination order.
 * Each row posts a hidden key, so the server can refuse a page that no longer matches the product.
 * A dialog edits the rarely used fields of an existing variant.
 */
export function VariantsCard({
  product,
  stock,
  t,
  locale,
  onPlanChange,
  onOptionCountChange,
  weightUnit,
  errors = NO_ERRORS,
  drafts: sharedDrafts,
  chosenLocationId: sharedLocationId,
  onLocationChange,
  onTrackingRequested,
}: {
  readonly product: ProductDetailDto;
  readonly stock: StockView;
  readonly t: Dictionary;
  readonly locale: Locale;
  /** The pending adds and removes, so the page can confirm removals on Save. */
  readonly onPlanChange: (summary: { adds: number; removes: number }) => void;
  /** How many complete options are typed, so the page can hide the single variant's cards. */
  readonly onOptionCountChange?: (count: number) => void;
  /** The store's weight unit: variant weights are typed and shown in it. */
  readonly weightUnit: WeightUnit;
  readonly errors?: Readonly<Record<string, string>>;
  /** The page's typed quantities, so they outlive this card and a server refresh. */
  readonly drafts?: StockDrafts | undefined;
  /**
   * The location the table shows (`null`: the default one), owned by the page because this card
   * remounts when a price or tracking is saved. Without `onLocationChange` the card keeps its own.
   */
  readonly chosenLocationId?: string | null | undefined;
  readonly onLocationChange?: ((locationId: string) => void) | undefined;
  /**
   * The variant dialog is saving a switch of tracking from off to on for this variant, or (`null`)
   * was refused. The page, which outlives this card, then points at the quantity when it shows.
   */
  readonly onTrackingRequested?: ((variantId: string | null) => void) | undefined;
}) {
  const editor = t.productEditor;
  const [typed, setTyped] = useState<MatrixOption[]>(() =>
    product.options.map((option) => ({ name: option.name, values: [...option.values] })),
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  // Typed prices and quantities, by row key. Controlled, so a failed Save does not reset them
  // (React 19 resets uncontrolled inputs when a form action finishes), and a value typed in
  // "Size=S" stays with it while other rows come and go.
  const [edits, setEdits] = useState<Readonly<Record<string, { price?: string }>>>({});
  function edit(key: string, patch: { price?: string }): void {
    setEdits((current) => ({ ...current, [key]: { ...current[key], ...patch } }));
  }
  // Plan 2B-3: the Available column belongs to the chosen location. Typed quantities are kept per
  // row and location (outside this card), so switching locations back and forth loses nothing;
  // only the chosen location's inputs are posted, together with its id in `stockLocationId`.
  const locationSelectId = useId();
  const [ownLocationId, setOwnLocationId] = useState<string | null>(stock.defaultLocationId);
  const chosenLocationId =
    onLocationChange === undefined ? ownLocationId : (sharedLocationId ?? null);
  const setLocationId = (id: string): void => {
    if (onLocationChange === undefined) setOwnLocationId(id);
    else onLocationChange(id);
  };
  // The choice stands while that location is still one of the active ones; a location registered
  // by a save (the shop had none) or deactivated since is followed here, not kept as a stale id.
  const locationId =
    chosenLocationId !== null &&
    stock.locations.some((location) => location.id === chosenLocationId)
      ? chosenLocationId
      : stock.defaultLocationId;
  const ownDrafts = useStockDrafts();
  const drafts = sharedDrafts ?? ownDrafts;
  // The rows with a quantity typed anywhere (any location): one of them may be a variant whose
  // tracking is off now, and its quantity would be silently left out of the save.
  const typedRows = new Set(
    drafts.touchedIdentities
      .map(parseStockIdentity)
      .filter((target) => target.scope === "row")
      .map((target) => target.subject),
  );
  const editing = product.variants.find((variant) => variant.id === editingId);

  // An option still being filled in (no name or no value yet) is not part of the table.
  const options = useMemo(
    () => typed.filter((option) => option.name.trim().length > 0 && option.values.length > 0),
    [typed],
  );
  const complete = options.length === typed.length;
  const plan = useMemo(
    () =>
      planOptionChange({
        productSku: product.sku,
        variants: product.variants,
        nextOptions: options,
      }),
    [product.sku, product.variants, options],
  );

  useEffect(() => {
    onPlanChange(plan.ok ? plan.summary : { adds: 0, removes: 0 });
  }, [plan, onPlanChange]);
  useEffect(() => {
    onOptionCountChange?.(options.length);
  }, [options.length, onOptionCountChange]);

  const first = product.variants[0];
  const readOnly = stock.readOnlyReason !== null;
  const levelsHere = locationId === null ? undefined : stock.byLocation[locationId];

  return (
    <Card>
      <CardHeader>
        <CardTitle>{editor.variantsCard}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <input type="hidden" name="optionsPresent" value="1" form={PRODUCT_FORM_ID} />
        <OptionsEditor initial={product.options} onChange={setTyped} t={t} />

        {!plan.ok && complete && (
          <p role="note" className="text-destructive text-sm">
            {plan.reason === "too_many_variants" ? editor.tooManyVariants : editor.invalidOptions}
          </p>
        )}

        {plan.ok && options.length > 0 && first !== undefined && (
          <>
            {stock.locations.length > 0 && locationId !== null && (
              <div className="flex flex-col gap-1">
                {stock.locations.length > 1 && (
                  <>
                    <Label htmlFor={locationSelectId}>{editor.location}</Label>
                    <select
                      id={locationSelectId}
                      value={locationId}
                      onChange={(event) => setLocationId(event.target.value)}
                      className="border-input bg-card text-foreground hover:border-foreground/40 duration-(--duration-fast) h-9 w-full max-w-xs rounded-xl border px-3.5 text-sm transition-colors ease-out"
                    >
                      {stock.locations.map((location) => (
                        <option key={location.id} value={location.id}>
                          {location.name}
                        </option>
                      ))}
                    </select>
                  </>
                )}
                <input
                  type="hidden"
                  name="stockLocationId"
                  value={locationId}
                  form={PRODUCT_FORM_ID}
                />
              </div>
            )}
            <Table aria-label={editor.variantsCard}>
              <TableHeader>
                <TableRow>
                  <TableHead>{editor.variant}</TableHead>
                  <TableHead>{editor.price}</TableHead>
                  <TableHead>{editor.available}</TableHead>
                  <TableHead className="text-end">{editor.committed}</TableHead>
                  <TableHead className="text-end">{editor.onHand}</TableHead>
                  <TableHead className="text-end">
                    <span className="sr-only">{editor.editVariant}</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {plan.rows.map((row, index) => {
                  const existing =
                    row.variantId === null
                      ? undefined
                      : product.variants.find((variant) => variant.id === row.variantId);
                  // A new row starts at the first variant's price, as the server will create it.
                  const source = existing ?? first;
                  const title = options
                    .map((option) => row.selection?.[option.name] ?? "")
                    .join(" / ");
                  const level = existing === undefined ? undefined : levelsHere?.[existing.id];
                  const key = rowKey(row.selection);
                  const typedRow = edits[key];
                  const identity = stockIdentity("row", key, locationId);
                  const serverAvailable =
                    existing === undefined ? "" : String(level?.available ?? 0);
                  const priceError = errors[`row-${index}-price`];
                  // What the page kept for this row and location (a refused write, a number that
                  // failed validation): by target, never by a position that can point at another
                  // row once the table changed. Alone, the card only has the posted name.
                  const availableError =
                    drafts.error(identity) ??
                    (sharedDrafts === undefined ? errors[`row-${index}-available`] : undefined);
                  return (
                    <TableRow key={key}>
                      <TableCell>
                        <input
                          type="hidden"
                          name={`row-${index}-key`}
                          value={key}
                          form={PRODUCT_FORM_ID}
                        />
                        <span className="flex flex-wrap items-center gap-2">
                          {title}
                          {existing === undefined && (
                            <Badge variant="accent">{editor.newVariant}</Badge>
                          )}
                        </span>
                      </TableCell>
                      <TableCell>
                        <Input
                          name={`row-${index}-price`}
                          form={PRODUCT_FORM_ID}
                          inputMode="decimal"
                          aria-label={`${editor.price}: ${title}`}
                          aria-invalid={priceError !== undefined ? true : undefined}
                          value={
                            typedRow?.price ??
                            fromMinorUnits(source.priceAmountMinor, source.currency)
                          }
                          onChange={(event) => edit(key, { price: event.target.value })}
                        />
                        {priceError !== undefined && (
                          <p className="text-destructive mt-1 text-xs">{priceError}</p>
                        )}
                      </TableCell>
                      <TableCell>
                        {existing !== undefined && !existing.tracksInventory ? (
                          <>
                            <span className="text-muted-foreground text-sm">
                              {editor.notTracked}
                            </span>
                            {!readOnly && typedRows.has(key) && (
                              <p role="note" className="text-muted-foreground mt-1 text-xs">
                                {editor.stockNotTrackedWarning}
                              </p>
                            )}
                          </>
                        ) : readOnly ? (
                          <span className="text-sm">
                            {stock.readOnlyReason !== null
                              ? "—"
                              : formatNumber(locale, level?.available ?? 0)}
                          </span>
                        ) : (
                          <>
                            <Input
                              type="text"
                              inputMode="numeric"
                              pattern={WHOLE_QUANTITY_PATTERN}
                              autoComplete="off"
                              name={`row-${index}-available`}
                              data-stock-identity={identity}
                              data-variant-id={existing?.id}
                              form={PRODUCT_FORM_ID}
                              aria-label={`${editor.available}: ${title}`}
                              aria-invalid={availableError !== undefined ? true : undefined}
                              placeholder="0"
                              value={drafts.value(identity, serverAvailable)}
                              readOnly={drafts.locked(identity)}
                              onChange={(event) =>
                                drafts.type(
                                  identity,
                                  normalizeDigits(event.target.value),
                                  serverAvailable,
                                )
                              }
                            />
                            {availableError !== undefined && (
                              <p className="text-destructive mt-1 text-xs">{availableError}</p>
                            )}
                          </>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-end tabular-nums">
                        {readOnly
                          ? null
                          : existing !== undefined && existing.tracksInventory
                            ? formatNumber(locale, level?.reserved ?? 0)
                            : "—"}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-end tabular-nums">
                        {readOnly
                          ? null
                          : existing !== undefined && existing.tracksInventory
                            ? formatNumber(locale, level?.onHand ?? 0)
                            : "—"}
                      </TableCell>
                      <TableCell className="text-end">
                        {existing !== undefined && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            data-edit-variant={existing.id}
                            onClick={() => setEditingId(existing.id)}
                          >
                            {editor.edit}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {stock.readOnlyReason !== null ? (
              <p role="note" className="text-muted-foreground text-xs">
                {editor.stockUnavailable}
              </p>
            ) : (
              <p className="text-muted-foreground text-xs">{editor.stockHint}</p>
            )}
          </>
        )}
      </CardContent>

      <Dialog
        open={editing !== undefined}
        onOpenChange={(open) => {
          if (!open) setEditingId(null);
        }}
      >
        {editing !== undefined && (
          <VariantDialog
            product={product}
            variant={editing}
            onClose={() => setEditingId(null)}
            t={t}
            locale={locale}
            weightUnit={weightUnit}
            onTrackingRequested={onTrackingRequested}
          />
        )}
      </Dialog>
    </Card>
  );
}

function VariantDialog({
  product,
  variant,
  onClose,
  t,
  locale,
  weightUnit,
  onTrackingRequested,
}: {
  readonly product: ProductDetailDto;
  readonly variant: ProductVariantDto;
  readonly onClose: () => void;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly weightUnit: WeightUnit;
  readonly onTrackingRequested?: ((variantId: string | null) => void) | undefined;
}) {
  const editor = t.productEditor;
  const [state, formAction, isPending] = useActionState(updateVariantDetailsAction, INITIAL_STATE);
  const errors = state.status === "error" ? state.fieldErrors : {};
  const { currency } = variant;
  const [tracked, setTracked] = useState(variant.tracksInventory);
  const [physical, setPhysical] = useState(variant.requiresShipping);

  // Set while this save turns tracking on: closing then must not hand focus back to the Edit
  // button, because the page is about to focus the variant's quantity input.
  const keepFocus = useRef(false);

  useEffect(() => {
    if (state.status === "success") onClose();
    // A refused save keeps the dialog and what was switched in it; the page is told it can stop
    // waiting for a quantity to point at.
    if (state.status === "error" && keepFocus.current) {
      keepFocus.current = false;
      onTrackingRequested?.(null);
    }
  }, [state, onClose, onTrackingRequested]);

  // A prevented submit with the form's data and an explicit transition, never a native form
  // action: React resets a form's controls when its action finishes, and a refused save must keep
  // what the merchant switched and typed.
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!variant.tracksInventory && data.has("tracksInventory")) {
      keepFocus.current = true;
      onTrackingRequested?.(variant.id);
    }
    startTransition(() => formAction(data));
  }

  return (
    <DialogContent
      onCloseAutoFocus={(event) => {
        if (keepFocus.current) event.preventDefault();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          {editor.editVariant}: {variantTitle(product, variant, t)}
        </DialogTitle>
        <DialogDescription>
          {editor.currency}: {currency}
        </DialogDescription>
      </DialogHeader>

      {/* Its own save (the variant-image action), apart from this dialog's Save. */}
      <VariantImagePicker
        productId={product.id}
        variantId={variant.id}
        productName={product.name}
        media={product.media ?? []}
        current={variant.imageId ?? null}
        t={t}
      />

      <form onSubmit={submit} className="flex flex-col gap-4">
        <input type="hidden" name="productId" value={product.id} />
        <input type="hidden" name="variantId" value={variant.id} />

        <PricingFields
          initial={{
            price: fromMinorUnits(variant.priceAmountMinor, currency),
            compareAtPrice:
              variant.compareAtAmountMinor === null
                ? ""
                : fromMinorUnits(variant.compareAtAmountMinor, currency),
            costPerItem:
              variant.costAmountMinor === null
                ? ""
                : fromMinorUnits(variant.costAmountMinor, currency),
            currency,
            taxable: variant.taxable,
          }}
          errors={errors}
          t={t}
          locale={locale}
          form={undefined}
          currencyEditable={false}
        />

        <section className="border-border flex flex-col gap-4 border-t pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-semibold">{editor.inventoryCard}</h4>
            <Switch
              name="tracksInventory"
              label={editor.inventoryTracked}
              checked={tracked}
              onCheckedChange={setTracked}
            />
          </div>
          <InventoryBody
            tracked={tracked}
            variant={variant}
            mode="edit"
            errors={errors}
            t={t}
            form={undefined}
          />
        </section>

        <section className="border-border flex flex-col gap-4 border-t pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-semibold">{editor.shippingCard}</h4>
            <Switch
              name="requiresShipping"
              label={editor.physicalProduct}
              checked={physical}
              onCheckedChange={setPhysical}
            />
          </div>
          <ShippingBody
            physical={physical}
            weightGrams={variant.weightGrams}
            weightUnit={weightUnit}
            errors={errors}
            t={t}
            form={undefined}
          />
        </section>

        {state.status === "error" && (
          <p role="alert" className="text-destructive text-sm">
            {state.message}
          </p>
        )}
        <div>
          <Button type="submit" loading={isPending}>
            {isPending ? editor.saving : editor.save}
          </Button>
        </div>
      </form>

      {product.variants.length > 1 && (
        <RemoveVariantButton productId={product.id} variantId={variant.id} t={t} />
      )}
    </DialogContent>
  );
}

function RemoveVariantButton({
  productId,
  variantId,
  t,
}: {
  readonly productId: string;
  readonly variantId: string;
  readonly t: Dictionary;
}) {
  const [state, formAction, isPending] = useActionState(removeProductVariantAction, INITIAL_STATE);
  return (
    <form
      action={formAction}
      onSubmit={(event) => {
        if (!window.confirm(t.productVariantsForm.confirmRemove)) {
          event.preventDefault();
        }
      }}
    >
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="variantId" value={variantId} />
      <Button type="submit" variant="ghost" size="sm" loading={isPending} disabled={isPending}>
        {isPending ? t.productVariantsForm.removing : t.productVariantsForm.remove}
      </Button>
      {state.status === "error" && (
        <p role="alert" className="text-destructive text-xs">
          {state.message}
        </p>
      )}
    </form>
  );
}

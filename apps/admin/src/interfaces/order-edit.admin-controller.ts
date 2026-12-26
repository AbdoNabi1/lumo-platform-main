import type { Product, ProductController } from "@platform/catalog";
import { CheckoutItem, type TaxCalculationPort } from "@platform/checkout";
import type { IdGenerator, Principal } from "@platform/contracts";
import { withTransactionRetry, type HoldUnits, type TenantUnitOfWork } from "@platform/inventory";
import {
  addedLineSnapshot,
  type AppliedCustomDiscount,
  type CustomDiscount,
  customDiscountAmount,
  customDiscountOf,
  type CustomDiscountTerms,
  editedLines,
  editedTotals,
  type Order,
  type OrderEdit,
  type OrderEditRefusal,
  type OrderEditRepository,
  type OrderItem,
  type OrderRepository,
  type OrderTotalsSnapshot,
  sameCustomDiscountTerms,
  type StaffDirectoryPort,
} from "@platform/orders";
import { logger } from "@platform/utils";
import { variantOf } from "../infrastructure/cross-context/variant-of";
import {
  OrderEditShortageError,
  stockChangesOf,
  type EditBlock,
  type EditVerdict,
  type OrderEditOutcome,
  type OrderEdits,
  type StockRaise,
} from "../infrastructure/cross-context/order-edit";
import type { OrderEditedMail } from "../infrastructure/cross-context/order-edited-notification.adapter";
import type { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";

const TRANSACTION_ATTEMPTS = 3;
/** The amounts live in INT4 columns. */
const MAX_AMOUNT_MINOR = 2_147_483_647;

export interface OrderEditChangesInput {
  readonly tenantId: string;
  readonly orderId: string;
  /** New quantities of lines of the order; 0 removes one, a line not named is unchanged. */
  readonly lines: readonly { readonly orderItemId: string; readonly quantity: number }[];
  readonly add: readonly {
    readonly productId: string;
    readonly variantId: string;
    readonly quantity: number;
  }[];
  /** Absent: the order's fee stays. */
  readonly shippingMinor?: number | undefined;
  /** The custom discount. Absent: the present one stays; `null`: it goes. */
  readonly discount?: CustomDiscountTerms | null | undefined;
}

export interface OrderEditSaveInput extends OrderEditChangesInput {
  readonly attemptId: string;
  /** Of the preview staff saw. */
  readonly orderVersion: number;
  /** The total staff saw. */
  readonly expectedTotalMinor: number;
  readonly reason: string | null;
  /** Mail the customer what was saved. Absent: no mail. */
  readonly notifyCustomer?: boolean | undefined;
}

/** What the catalog says of an added line now, or the answer that says why it cannot be sold. */
export type EditMerchandise = (
  line: { readonly productId: string; readonly variantId: string },
  tenantId: string,
) => Promise<
  | {
      readonly productId: string;
      readonly variantId: string;
      readonly sku: string;
      readonly title: string;
      readonly variantTitle: string | null;
      readonly amountMinor: number;
      readonly currency: string;
    }
  | { readonly refusal: AdminResponse }
>;

interface EditedLineChange {
  readonly name: string;
  readonly variantTitle: string | null;
  /** Only when the line has no variant title and another line of the edit has its name. */
  readonly sku?: string;
  readonly from: number;
  readonly to: number;
}

/** What the order page is told about editing. For staff only: the reason never reaches the customer. */
export interface OrderEditView {
  readonly edit: {
    readonly allowed: boolean;
    readonly blockedBy?: EditBlock;
    /** Present when `allowed`: the version a preview answers while the order has not moved. */
    readonly orderVersion?: number;
    /** Present when `allowed`: the order's custom discount. Its presence tells the web it may give one. */
    readonly customDiscount?: CustomDiscount | null;
  };
  /** Newest first. `null`: they could not be read, which is not the same as none. */
  readonly edits:
    | readonly {
        readonly at: string;
        /** `null`: the person can no longer be named. */
        readonly staffName: string | null;
        readonly reason: string | null;
        readonly added: readonly EditedLineChange[];
        readonly removed: readonly EditedLineChange[];
        readonly changed: readonly EditedLineChange[];
        /** Both present when the fee changed. */
        readonly shippingFrom?: number;
        readonly shippingTo?: number;
        /** Both present when the custom discount's type, value or reason changed. */
        readonly customDiscountFrom?: CustomDiscount | null;
        readonly customDiscountTo?: CustomDiscount | null;
        readonly beforeTotalMinor: number;
        readonly afterTotalMinor: number;
      }[]
    | null;
}

export interface OrderEditAdminControllerDeps {
  readonly edits: Pick<OrderEdits, "verdict" | "shortages" | "save">;
  readonly orders: Pick<OrderRepository, "findById">;
  readonly stored: Pick<OrderEditRepository, "findByAttempt" | "listByOrder">;
  readonly merchandise: EditMerchandise;
  readonly products: Pick<ProductController, "get">;
  readonly taxes: TaxCalculationPort;
  readonly staff: StaffDirectoryPort;
  readonly mail: OrderEditedMail;
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly guard: AdminGuard;
  readonly idGenerator: IdGenerator;
}

const answer = (
  status: number,
  code: string,
  message: string,
  facts: object = {},
): AdminResponse => ({ status, body: { code, message, ...facts } });

const UNAVAILABLE = answer(
  503,
  "ORDER_EDIT_UNAVAILABLE",
  "The order was not changed. Try again in a moment.",
);
const NOT_FOUND = answer(404, "ORDER_NOT_FOUND", "Order not found");
const MISMATCH = answer(
  409,
  "ORDER_EDIT_MISMATCH",
  "This save was already used for another change. Reload the order.",
);
const blocked = (blockedBy: EditBlock): AdminResponse =>
  answer(409, "ORDER_NOT_EDITABLE", "This order can no longer be edited.", { blockedBy });

type QuoteRefusal =
  | OrderEditRefusal
  | "NOTHING_CHANGED"
  | "TOTAL_OUT_OF_RANGE"
  | "CURRENCY_MISMATCH"
  | "PRODUCT_UNAVAILABLE";

const REFUSALS: Readonly<Record<QuoteRefusal, string>> = {
  UNKNOWN_LINE: "A line is not on this order.",
  DUPLICATE_LINE: "A line is named twice.",
  VARIANT_ALREADY_ON_ORDER: "This product is already on the order. Change its quantity instead.",
  EMPTY_ORDER: "An order needs at least one line. Cancel the order instead.",
  TOO_MANY_LINES: "An order can have at most 100 lines.",
  INVALID_QUANTITY: "A quantity is not valid.",
  NOTHING_CHANGED: "Nothing was changed.",
  TOTAL_OUT_OF_RANGE: "The new total is zero or too large.",
  CURRENCY_MISMATCH: "A product is priced in another currency than the order.",
  PRODUCT_UNAVAILABLE: "A product can no longer be sold, so its quantity cannot go up.",
};
const refuse = (code: QuoteRefusal): { readonly refusal: AdminResponse } => ({
  refusal: answer(422, code, REFUSALS[code]),
});

/** An edit worked out from one reading of the order; nothing of it is stored. */
interface Quote {
  readonly items: readonly OrderItem[];
  readonly custom: AppliedCustomDiscount | null;
  readonly totals: OrderTotalsSnapshot;
  readonly hold: readonly HoldUnits[];
}

const totalsOf = (totals: OrderTotalsSnapshot) => ({
  subtotalMinor: totals.subtotalMinor,
  discountMinor: totals.discountMinor,
  shippingMinor: totals.shippingMinor,
  shippingDiscountMinor: totals.shippingDiscountMinor,
  taxMinor: totals.taxMinor,
  taxIncluded: totals.taxIncluded,
  totalMinor: totals.totalMinor,
});

const lower = (input: OrderEditChangesInput) => ({
  orderId: input.orderId.toLowerCase(),
  lines: input.lines.map((line) => ({ ...line, orderItemId: line.orderItemId.toLowerCase() })),
  add: input.add.map((line) => ({
    ...line,
    productId: line.productId.toLowerCase(),
    variantId: line.variantId.toLowerCase(),
  })),
});

/** A custom discount as an answer shows it: without its shares of the lines. */
const shownDiscount = (custom: AppliedCustomDiscount | null): CustomDiscount | null => {
  if (custom === null) return null;
  const { lines: _shares, ...shown } = custom;
  return shown;
};

/**
 * The discount the attempt asked for (without the key: the one the order had) is the one that was saved. Terms that
 * come to nothing on the saved goods leave none, and a repeat of them is still the same edit.
 */
function sameDiscount({ before, after }: OrderEdit, input: OrderEditSaveInput): boolean {
  const asked = input.discount === undefined ? (before.customDiscount ?? null) : input.discount;
  const saved = after.customDiscount ?? null;
  if (sameCustomDiscountTerms(asked, saved)) return true;
  return (
    saved === null &&
    asked !== null &&
    customDiscountAmount(asked, after.subtotalMinor - after.discountMinor) === 0
  );
}

/** Whether a repeat of an attempt asks for what was stored under it. */
function sameEdit(stored: OrderEdit, input: OrderEditSaveInput): boolean {
  const { before, after } = stored;
  const quantities = new Map(after.lines.map((line) => [line.orderItemId, line.quantity]));
  const old = new Set(before.lines.map((line) => line.orderItemId));
  return (
    stored.orderId === input.orderId &&
    stored.reason === input.reason &&
    after.totalMinor === input.expectedTotalMinor &&
    input.lines.every((line) => (quantities.get(line.orderItemId) ?? 0) === line.quantity) &&
    input.add.every((asked) =>
      after.lines.some(
        (line) =>
          !old.has(line.orderItemId) &&
          line.productRef === asked.productId &&
          line.variantRef === asked.variantId &&
          line.quantity === asked.quantity,
      ),
    ) &&
    (input.shippingMinor === undefined || after.shippingMinor === input.shippingMinor) &&
    sameDiscount(stored, input)
  );
}

const outcomeOf = ({ orderId, attemptId, before, after, createdAt }: OrderEdit): AdminResponse => ({
  status: 200,
  body: {
    orderId,
    attemptId,
    currency: after.currency,
    beforeTotalMinor: before.totalMinor,
    afterTotalMinor: after.totalMinor,
    differenceMinor: after.totalMinor - before.totalMinor,
    at: createdAt.toISOString(),
  },
});

/**
 * Wave 3b-4a, Shopify's "Edit order" for an unpaid cash order. A preview says what an edit would do and stores nothing;
 * the save works the same edit out again and saves it only when the order and the total are what staff saw.
 */
export class OrderEditAdminController {
  constructor(private readonly deps: OrderEditAdminControllerDeps) {}

  /** For an order the caller was already allowed to read. A failed read offers no edit; it never fails the page. */
  async viewOf(principal: Principal, tenantId: string, order: Order): Promise<OrderEditView> {
    const orderId = order.id.toString();
    try {
      const mayEdit = await this.deps.guard.allows(principal, "orders:edit");
      const { rows, verdict } = await this.deps.tenantUnitOfWork.run(tenantId, async (tx) => ({
        rows: await this.deps.stored.listByOrder(orderId, tenantId, tx),
        verdict: mayEdit ? await this.deps.edits.verdict(tenantId, order, tx) : undefined,
      }));
      const edits = [];
      for (const row of [...rows].reverse()) edits.push(await this.entryOf(row, tenantId));
      const blockedBy = verdict?.blockedBy;
      return {
        edit: {
          allowed: verdict !== undefined && blockedBy === null,
          ...(verdict !== undefined && blockedBy === null
            ? { orderVersion: order.version, customDiscount: customDiscountOf(order) }
            : {}),
          ...(blockedBy === undefined || blockedBy === null ? {} : { blockedBy }),
        },
        edits,
      };
    } catch (error) {
      this.log("reading what the page shows failed", tenantId, orderId, error);
      return { edit: { allowed: false }, edits: null };
    }
  }

  async preview(principal: Principal, input: OrderEditChangesInput): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "orders:edit");
    if (denied) return denied;
    const asked = { ...input, ...lower(input) };
    try {
      return await this.previewOf(asked);
    } catch (error) {
      this.log("preview failed", asked.tenantId, asked.orderId, error);
      return UNAVAILABLE;
    }
  }

  async save(principal: Principal, input: OrderEditSaveInput): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "orders:edit");
    if (denied) return denied;
    const asked = { ...input, ...lower(input), attemptId: input.attemptId.toLowerCase() };
    try {
      return await this.saveOnce(principal, asked);
    } catch (error) {
      this.log("saving failed", asked.tenantId, asked.orderId, error);
      return UNAVAILABLE;
    }
  }

  private async saveOnce(principal: Principal, input: OrderEditSaveInput): Promise<AdminResponse> {
    const { tenantId, orderId, attemptId, orderVersion } = input;
    // A repeat is answered from the record, whatever the order has become.
    const known = await this.deps.stored.findByAttempt(attemptId, tenantId);
    if (known !== null) return this.again(known, input);
    const read = await this.read(tenantId, orderId);
    if (read === null) return NOT_FOUND;
    const { order, verdict } = read;
    // The same press twice: the other one may have saved since the check above.
    if (verdict.blockedBy !== null) return this.unlessSaved(input, blocked(verdict.blockedBy));
    const quoted = await this.quote(tenantId, order, input);
    if ("refusal" in quoted) {
      const stale = order.version !== orderVersion && quoted.refusal.status === 422;
      return this.unlessSaved(input, stale ? await this.changed() : quoted.refusal);
    }
    const { items, totals, hold } = quoted.quote;
    if (totals.totalMinor !== input.expectedTotalMinor) {
      return this.unlessSaved(input, await this.changed(input));
    }
    const save = {
      tenantId,
      attemptId,
      orderId,
      actorId: principal.id,
      reason: input.reason,
      orderVersion,
      items,
      totals,
      hold,
    };
    let outcome: OrderEditOutcome;
    try {
      outcome = await withTransactionRetry(TRANSACTION_ATTEMPTS, () =>
        this.deps.tenantUnitOfWork.run(tenantId, (tx) => this.deps.edits.save(save, tx)),
      );
    } catch (error) {
      if (!(error instanceof OrderEditShortageError)) throw error;
      const { shortages } = error;
      logger.info("order edit: not enough stock", { tenantId, orderId, lines: shortages.length });
      return answer(409, "ORDER_EDIT_OUT_OF_STOCK", "There is not enough stock for some lines.", {
        shortages: named(shortages, items),
      });
    }
    if (outcome.saved) {
      logger.info("order edit: saved", {
        tenantId,
        orderId,
        attemptId,
        lines: outcome.edit.after.lines.length,
      });
      // Only the call that stored the edit mails it, so a repeat never mails twice.
      if (input.notifyCustomer === true) this.tell(tenantId, order, outcome.edit);
      return outcomeOf(outcome.edit);
    }
    switch (outcome.reason) {
      case "stored":
        return this.again(outcome.edit, input);
      case "blocked":
        return blocked(outcome.blockedBy);
      case "changed":
        return this.changed(input);
      case "order_not_found":
        return NOT_FOUND;
    }
  }

  /** Never awaited (a mail can take 20 s) and never part of the answer: the edit is committed. */
  private tell(tenantId: string, order: Order, edit: OrderEdit): void {
    const failed = (error: unknown): void =>
      this.log("mailing the customer failed", tenantId, edit.orderId, error);
    try {
      void this.deps.mail
        .edited({
          tenantId,
          orderNumber: order.orderNumber.value,
          customerRef: order.customerRef,
          edit,
        })
        .catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  private again(known: OrderEdit, input: OrderEditSaveInput): AdminResponse {
    return sameEdit(known, input) ? outcomeOf(known) : MISMATCH;
  }

  private async unlessSaved(
    input: OrderEditSaveInput,
    otherwise: AdminResponse,
  ): Promise<AdminResponse> {
    const known = await this.deps.stored.findByAttempt(input.attemptId, input.tenantId);
    return known === null ? otherwise : this.again(known, input);
  }

  /** With a fresh preview when one can be made from what was asked. */
  private async changed(input?: OrderEditChangesInput): Promise<AdminResponse> {
    let preview: AdminResponse | undefined;
    if (input !== undefined) {
      try {
        preview = await this.previewOf(input);
      } catch (error) {
        this.log("fresh preview failed", input.tenantId, input.orderId, error);
      }
    }
    return answer(
      409,
      "ORDER_EDIT_CHANGED",
      "The order changed while it was being edited. Check it and try again.",
      preview?.status === 200 ? { preview: preview.body } : {},
    );
  }

  /** The order and whether it may be edited, read together. `null`: not this shop's order. */
  private read(
    tenantId: string,
    orderId: string,
  ): Promise<{ readonly order: Order; readonly verdict: EditVerdict } | null> {
    return this.deps.tenantUnitOfWork.run(tenantId, async (tx) => {
      const order = await this.deps.orders.findById(orderId, tenantId, tx);
      if (order === null) return null;
      return { order, verdict: await this.deps.edits.verdict(tenantId, order, tx) };
    });
  }

  private async previewOf(input: OrderEditChangesInput): Promise<AdminResponse> {
    const { tenantId, orderId } = input;
    const read = await this.read(tenantId, orderId);
    if (read === null) return NOT_FOUND;
    const { order, verdict } = read;
    if (verdict.blockedBy !== null) return blocked(verdict.blockedBy);
    const quoted = await this.quote(tenantId, order, input);
    if ("refusal" in quoted) return quoted.refusal;
    const { items, custom, totals, hold } = quoted.quote;
    const shortages = await this.deps.tenantUnitOfWork.run(tenantId, (tx) =>
      this.deps.edits.shortages(tenantId, orderId, hold, tx),
    );
    const before = order.totals;
    if (before === undefined) throw new Error("an editable order lost its totals");
    const onOrder = new Set(order.items.map((item) => item.id.toString()));
    return {
      status: 200,
      body: {
        orderVersion: order.version,
        currency: order.currency,
        lines: items.map((item) => {
          const { snapshot } = item;
          const id = item.id.toString();
          return {
            /** `null`: a line the edit would add. */
            orderItemId: onOrder.has(id) ? id : null,
            productId: snapshot.productId,
            variantId: snapshot.variantRef ?? null,
            name: snapshot.name,
            variantTitle: snapshot.variantTitle ?? null,
            sku: snapshot.sku ?? null,
            unitPriceMinor: snapshot.unitPrice.amountMinor,
            quantity: item.quantity,
            discountMinor: item.discountMinor ?? 0,
          };
        }),
        before: totalsOf(before),
        after: totalsOf(totals),
        customDiscount: shownDiscount(custom),
        differenceMinor: totals.totalMinor - before.totalMinor,
        stopsFulfilment: verdict.stopsFulfilment,
        shortages: named(shortages, items),
      },
    };
  }

  /** Works the edit out from this reading of the order: catalog prices, tax and the stock facts, never the client's. */
  private async quote(
    tenantId: string,
    order: Order,
    input: OrderEditChangesInput,
  ): Promise<{ readonly quote: Quote } | { readonly refusal: AdminResponse }> {
    const old = order.totals;
    if (old === undefined) throw new Error("an editable order lost its totals");
    const add = [];
    for (const line of input.add) {
      const found = await this.deps.merchandise(line, tenantId);
      if ("refusal" in found) return found;
      if (found.currency !== order.currency) return refuse("CURRENCY_MISMATCH");
      add.push({
        id: this.deps.idGenerator.generate(),
        snapshot: addedLineSnapshot(found),
        quantity: line.quantity,
      });
    }
    const { lines, discount } = input;
    const edited = editedLines(order, {
      lines,
      add,
      ...(discount === undefined ? {} : { discount }),
    });
    if (typeof edited === "string") return refuse(edited);
    const { items, custom } = edited;
    const shippingMinor = input.shippingMinor ?? old.shippingMinor;
    const kept = new Map(order.items.map((item) => [item.id.toString(), item.quantity]));
    if (
      shippingMinor === old.shippingMinor &&
      items.length === order.items.length &&
      items.every((item) => kept.get(item.id.toString()) === item.quantity) &&
      sameCustomDiscountTerms(customDiscountOf(order), custom)
    ) {
      return refuse("NOTHING_CHANGED");
    }
    const tax = await this.taxOf(tenantId, order, items, shippingMinor);
    if (tax === null) return refuse("TOTAL_OUT_OF_RANGE");
    const totals = editedTotals(order, items, { shippingMinor, tax, custom });
    if (totals === "TOTAL_OUT_OF_RANGE") return refuse(totals);
    const hold = await this.holdOf(tenantId, stockChangesOf(order.items, items).raise);
    if (hold === null) return refuse("PRODUCT_UNAVAILABLE");
    return { quote: { items, custom, totals, hold } };
  }

  /** `null`: the goods alone are more than an order can hold. A failed calculation throws; it is never "no tax". */
  private async taxOf(
    tenantId: string,
    order: Order,
    items: readonly OrderItem[],
    shippingMinor: number,
  ): Promise<{ readonly taxMinor: number; readonly included: boolean } | null> {
    const goods = items.reduce((sum, item) => sum + item.lineTotal.amountMinor, 0);
    if (goods > MAX_AMOUNT_MINOR) return null;
    const lines = items.map((item) => {
      const { productId, variantRef, sku, name, variantTitle, unitPrice } = item.snapshot;
      const line = CheckoutItem.create(
        productId,
        item.quantity,
        unitPrice.amountMinor,
        order.currency,
        variantRef === undefined
          ? undefined
          : {
              variantRef,
              sku: sku ?? "",
              title: name,
              variantTitle: variantTitle ?? null,
            },
      );
      if (!line.ok) throw line.error;
      return line.value;
    });
    const { country, province } = order.shippingAddress;
    return this.deps.taxes.calculate(
      lines,
      { country, ...(province === undefined ? {} : { province }) },
      shippingMinor,
      order.currency,
      tenantId,
      {
        orderMinor: items.reduce((sum, item) => sum + (item.discountMinor ?? 0), 0),
        shippingMinor: Math.min(order.totals?.shippingDiscountMinor ?? 0, shippingMinor),
      },
    );
  }

  /** The tracked units to hold, by the catalog's variant; `null`: one of them can no longer be sold. */
  private async holdOf(
    tenantId: string,
    raises: readonly StockRaise[],
  ): Promise<readonly HoldUnits[] | null> {
    const hold = new Map<string, HoldUnits>();
    for (const { productId, variantRef, quantity } of raises) {
      const product = await this.product(tenantId, productId);
      const variant =
        product === undefined || product.deleted ? undefined : variantOf(product, variantRef);
      if (variant === undefined) return null;
      if (!variant.attributes.tracksInventory) continue;
      const variantId = variant.id.toString();
      hold.set(variantId, {
        productId,
        variantId,
        quantity: quantity + (hold.get(variantId)?.quantity ?? 0),
        policy: variant.attributes.inventoryPolicy === "continue" ? "continue" : "deny",
      });
    }
    return [...hold.values()];
  }

  private async product(tenantId: string, productId: string): Promise<Product | undefined> {
    const response = await this.deps.products.get({ productId, tenantId });
    if (response.status === 404) return undefined;
    if (response.status !== 200) throw new Error(`product read answered ${response.status}`);
    return response.body as Product;
  }

  private async entryOf(
    row: OrderEdit,
    tenantId: string,
  ): Promise<NonNullable<OrderEditView["edits"]>[number]> {
    const { before, after } = row;
    const old = new Map(before.lines.map((line) => [line.orderItemId, line]));
    const kept = new Set(after.lines.map((line) => line.orderItemId));
    // Every line of the edit once, whichever side it is on: two that read the same are told apart by their SKU.
    const lines = new Map(
      [...before.lines, ...after.lines].map((line) => [line.orderItemId, line]),
    );
    const named = new Map<string, number>();
    for (const { name } of lines.values()) named.set(name, (named.get(name) ?? 0) + 1);
    const change = (
      line: (typeof after.lines)[number],
      from: number,
      to: number,
    ): EditedLineChange => {
      const { name, variantTitle, sku } = line;
      const alike = !variantTitle && (named.get(name) ?? 0) > 1;
      return { name, variantTitle, ...(alike && sku ? { sku } : {}), from, to };
    };
    return {
      at: row.createdAt.toISOString(),
      staffName: await this.staffName(row.actorId, tenantId),
      reason: row.reason,
      added: after.lines
        .filter((line) => !old.has(line.orderItemId))
        .map((line) => change(line, 0, line.quantity)),
      removed: before.lines
        .filter((line) => !kept.has(line.orderItemId))
        .map((line) => change(line, line.quantity, 0)),
      changed: after.lines.flatMap((line) => {
        const from = old.get(line.orderItemId)?.quantity;
        return from === undefined || from === line.quantity
          ? []
          : [change(line, from, line.quantity)];
      }),
      ...(before.shippingMinor === after.shippingMinor
        ? {}
        : { shippingFrom: before.shippingMinor, shippingTo: after.shippingMinor }),
      ...(sameCustomDiscountTerms(before.customDiscount ?? null, after.customDiscount ?? null)
        ? {}
        : {
            customDiscountFrom: before.customDiscount ?? null,
            customDiscountTo: after.customDiscount ?? null,
          }),
      beforeTotalMinor: before.totalMinor,
      afterTotalMinor: after.totalMinor,
    };
  }

  private async staffName(actorId: string, tenantId: string): Promise<string | null> {
    try {
      const name = (await this.deps.staff.displayNameOf(actorId, tenantId))?.trim() ?? "";
      return name === "" ? null : name;
    } catch {
      return null;
    }
  }

  /** Ids and codes only: an error's text may carry the reason, a name or an address. */
  private log(what: string, tenantId: string, orderId: string, error: unknown): void {
    const code = (error as { readonly code?: unknown } | null)?.code;
    logger.error(`order edit: ${what}`, {
      tenantId,
      orderId,
      error: typeof code === "string" ? code : error instanceof Error ? error.name : "unknown",
    });
  }
}

/** A shortage with the names of its line in the edited order. */
function named(
  shortages: OrderEditShortageError["shortages"],
  items: readonly OrderItem[],
): readonly (OrderEditShortageError["shortages"][number] & {
  readonly name: string;
  readonly variantTitle: string | null;
})[] {
  return shortages.map((shortage) => {
    const line =
      items.find((item) => item.snapshot.variantRef === shortage.variantId) ??
      items.find(
        (item) =>
          item.snapshot.variantRef === undefined && item.snapshot.productId === shortage.productId,
      );
    return {
      ...shortage,
      name: line?.snapshot.name ?? "",
      variantTitle: line?.snapshot.variantTitle ?? null,
    };
  });
}

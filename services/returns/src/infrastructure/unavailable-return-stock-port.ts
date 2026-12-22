import type {
  AcceptPreviewDto,
  ReturnStockPort,
  ReturnStockRequest,
  ReturnStockResult,
} from "../application/ports";

/** No production stock adapter is invented: stock operations fail closed until the coordinator is supplied. */
export class UnavailableReturnStockPort implements ReturnStockPort {
  preview(_request: ReturnStockRequest, _tx: unknown): Promise<AcceptPreviewDto> {
    return Promise.reject(new Error("Return stock preview unavailable"));
  }
  apply(request: ReturnStockRequest, _tx: unknown): Promise<ReturnStockResult> {
    if (request.lines.some((line) => line.disposition === "restock"))
      return Promise.resolve({ ok: false, refusal: { code: "RESTOCK_UNAVAILABLE" } });
    return Promise.resolve({
      ok: true,
      lines: request.lines.map((line) => ({
        orderItemRef: line.orderItemRef,
        disposition: line.disposition,
        requestedQuantity: line.quantity,
        appliedQuantity: 0,
        outcome: "no_stock_effect",
        itemId: null,
        warehouseId: null,
      })),
    });
  }
}

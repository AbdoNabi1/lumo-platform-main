import type { AcceptItems, AcceptDecisionInput } from "../application/accept-items.use-case";
import type { Result } from "@platform/types";
import type { DomainError } from "@platform/utils";
import type {
  CreateReturnRequest,
  CreateReturnRequestInput,
} from "../application/create-return-request.use-case";
import type {
  GetReturnByOrder,
  GetReturnByOrderInput,
} from "../application/get-return-by-order.use-case";
import type {
  FinishReturnRefund,
  FinishReturnRefundInput,
} from "../application/finish-return-refund.use-case";
import type { InspectItems, InspectItemsInput } from "../application/inspect-items.use-case";
import type {
  ListReturnsByOrder,
  ListReturnsByOrderInput,
} from "../application/list-returns-by-order.use-case";
import type {
  MarkReceivedInput,
  MarkReturnReceived,
} from "../application/mark-return-received.use-case";
import type { RejectItems, RejectItemsInput } from "../application/reject-items.use-case";
import type {
  AdvanceReturn,
  AdvanceReturnInput,
  DecideApproval,
  DecideApprovalInput,
  DecideResolution,
  DecideResolutionInput,
  GenerateRma,
  GenerateRmaInput,
  ReceivePackage,
  ReceivePackageInput,
} from "../application/return-lifecycle.use-cases";
import { ReturnRefusalError } from "../domain/errors";
import { type ControllerResponse, present } from "./presenter";

export interface ReturnsControllerDeps {
  readonly createReturnRequest: CreateReturnRequest;
  readonly decideApproval: DecideApproval;
  readonly generateRma: GenerateRma;
  readonly receivePackage: ReceivePackage;
  readonly markReturnReceived: MarkReturnReceived;
  readonly inspectItems: InspectItems;
  readonly rejectItems: RejectItems;
  readonly acceptItems: AcceptItems;
  readonly advanceReturn: AdvanceReturn;
  readonly decideResolution: DecideResolution;
  readonly finishReturnRefund: FinishReturnRefund;
  readonly getReturnByOrder: GetReturnByOrder;
  readonly listReturnsByOrder: ListReturnsByOrder;
}

/** What the refused legacy accept answers: the named replacement action and the UI version that speaks to it. */
const ACCEPT_UPDATE_REQUIRED = {
  requiredUiVersion: "w3b1b3",
  endpoint: "accept-decision",
} as const;

/** Framework-agnostic interface boundary for returns use-cases (no HTTP server). */
export class ReturnsController {
  private readonly deps: ReturnsControllerDeps;

  constructor(deps: ReturnsControllerDeps) {
    this.deps = deps;
  }

  /** 201 for a fresh request, 200 for a replay of an identical keyed create (`present` cannot express it). */
  async create(input: CreateReturnRequestInput): Promise<ControllerResponse> {
    const result = await this.deps.createReturnRequest.execute(input);
    return present(result, result.ok && result.value.replay ? 200 : 201);
  }

  async decision(input: DecideApprovalInput): Promise<ControllerResponse> {
    return present(await this.deps.decideApproval.execute(input), 200);
  }

  async rma(input: GenerateRmaInput): Promise<ControllerResponse> {
    return present(await this.deps.generateRma.execute(input), 200);
  }

  /** LEGACY `/receive`: an unverified staff receipt (`legacy_staff_receipt`), never manual evidence. */
  async receive(input: ReceivePackageInput): Promise<ControllerResponse> {
    return present(await this.deps.receivePackage.execute(input), 200);
  }

  /** The manual receipt attestation (`mark-received`); the only writer of manual evidence. */
  async markReceived(input: MarkReceivedInput): Promise<ControllerResponse> {
    return present(await this.deps.markReturnReceived.execute(input), 200);
  }

  async inspection(input: InspectItemsInput): Promise<ControllerResponse> {
    return present(await this.deps.inspectItems.execute(input), 200);
  }

  async acceptDecision(input: AcceptDecisionInput): Promise<ControllerResponse> {
    return present(await this.deps.acceptItems.execute(input), 200);
  }

  async rejectItems(input: RejectItemsInput): Promise<ControllerResponse> {
    return present(await this.deps.rejectItems.execute(input), 200);
  }

  /**
   * LEGACY accept: the stub acceptance path is gone, so this route NEVER succeeds — it answers 409 `UPDATE_REQUIRED` and
   * touches nothing (no state change, no stock, no event). The versioned accept decision arrives with its own endpoint.
   */
  accept(_input: {
    readonly tenantId: string;
    readonly returnId: string;
  }): Promise<ControllerResponse> {
    const refused: Result<never, DomainError> = {
      ok: false,
      error: new ReturnRefusalError(
        "UPDATE_REQUIRED",
        "accepting items now needs the updated returns screen; this request changed nothing",
        { details: ACCEPT_UPDATE_REQUIRED },
      ),
    };
    return Promise.resolve(present(refused, 409));
  }

  async advance(input: AdvanceReturnInput): Promise<ControllerResponse> {
    return present(await this.deps.advanceReturn.execute(input), 200);
  }

  async resolution(input: DecideResolutionInput): Promise<ControllerResponse> {
    return present(await this.deps.decideResolution.execute(input), 200);
  }

  /** 200 = paid. 202 = sent, not confirmed: NOT success. */
  async finishRefund(input: FinishReturnRefundInput): Promise<ControllerResponse> {
    const result = await this.deps.finishReturnRefund.execute(input);
    return present(result, result.ok && result.value.state === "unconfirmed" ? 202 : 200);
  }

  async getByOrder(input: GetReturnByOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.getReturnByOrder.execute(input), 200);
  }

  async listByOrder(input: ListReturnsByOrderInput): Promise<ControllerResponse> {
    return present(await this.deps.listReturnsByOrder.execute(input), 200);
  }
}

import { runReadScoped, type Database, type Prisma, type TransactionClient } from "@platform/db";
import type { EventContext, OutboxWriter } from "@platform/messaging";
import { ConcurrencyError, UnexpectedError } from "@platform/utils";
import type { ReturnRequest } from "../domain/return-request";
import type { ReturnListing, ReturnRequestRepository } from "../domain/return-request-repository";
import { ReturnRequestMapper } from "./return-request.mapper";

export interface PrismaReturnRequestRepositoryDeps {
  readonly prisma: Database;
  readonly outbox: OutboxWriter<TransactionClient>;
  readonly context: EventContext;
}

/** The partial unique index `(tenant_id, submission_key) WHERE submission_key IS NOT NULL` (migration section 4). */
export const SUBMISSION_KEY_INDEX = "return_requests_submission_key_idx";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function targetNames(error: { readonly meta?: unknown }): readonly string[] {
  const meta = error.meta;
  if (typeof meta !== "object" || meta === null) return [];
  const target = (meta as { readonly target?: unknown }).target;
  if (Array.isArray(target)) return target.filter((t): t is string => typeof t === "string");
  return typeof target === "string" ? [target] : [];
}

/**
 * True when `error` is the unique violation of the submission-key index: Prisma `P2002` whose `meta.target` names the
 * index or its column, OR whose raw message does. Prisma's `meta.target` for a PARTIAL unique index is not guaranteed
 * to be the index name (it can be the column list or absent), so an unidentifiable `P2002` on a keyed insert is also
 * treated as the key collision — the safe response to both is the same (roll back, re-read by key). A `P2002` that
 * positively names another constraint (the primary key) is never mistaken for it.
 */
export function isSubmissionKeyCollision(error: unknown, keyed: boolean): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    readonly code?: unknown;
    readonly message?: unknown;
    readonly meta?: unknown;
  };
  if (candidate.code !== "P2002") return false;
  const targets = targetNames(candidate);
  const message = typeof candidate.message === "string" ? candidate.message : "";
  if (
    targets.some((t) => t === SUBMISSION_KEY_INDEX || t.includes("submission_key")) ||
    message.includes(SUBMISSION_KEY_INDEX) ||
    message.includes("submission_key")
  ) {
    return true;
  }
  const namesOtherConstraint =
    targets.some((t) => /pkey/i.test(t) || t === "id") || /pkey/i.test(message);
  return keyed && !namesOtherConstraint;
}

/**
 * Production `ReturnRequestRepository` on the `returns` schema. Attempts are append-only
 * (`skipDuplicates`, PK = entity id — the observability trail is never rewritten). Optimistic
 * locking + same-transaction outbox per ADR-0003. No card/rate/PII data (G-27).
 *
 * Every read is tenant-predicated explicitly (raw SQL and the nested `attempts` include included): the tenant GUC is
 * defence in depth, not the only filter.
 */
export class PrismaReturnRequestRepository implements ReturnRequestRepository {
  private readonly deps: PrismaReturnRequestRepositoryDeps;

  constructor(deps: PrismaReturnRequestRepositoryDeps) {
    this.deps = deps;
  }

  async save(returnRequest: ReturnRequest, tenantId: string, tx?: unknown): Promise<void> {
    const client = this.requireTx(tx);
    const returnId = returnRequest.id.toString();
    const row = ReturnRequestMapper.toRow(returnRequest, tenantId);
    const items = row.items as unknown as Prisma.InputJsonValue;
    const decision = row.decision as Prisma.InputJsonObject;
    const receiptEvidence = row.receiptEvidence as Prisma.InputJsonObject;

    if (returnRequest.version === 0) {
      try {
        await client.returnRequest.create({
          data: {
            ...row,
            items,
            approval: row.approval,
            inspections: row.inspections,
            refundDecision: row.refundDecision,
            decision,
            receiptEvidence,
          },
        });
      } catch (error) {
        if (isSubmissionKeyCollision(error, returnRequest.submission !== undefined)) {
          // The losing insert aborted this transaction: surface a retryable conflict so the whole attempt re-runs on a
          // fresh transaction, re-reads the key and answers replay / RETURN_SUBMISSION_CONFLICT.
          throw new ConcurrencyError(
            `ReturnRequest ${returnId} submission key collided with a concurrent create`,
            { cause: error },
          );
        }
        throw error;
      }
    } else {
      const updated = await client.returnRequest.updateMany({
        where: { id: returnId, tenantId, version: returnRequest.version },
        data: {
          status: row.status,
          // `items` carries the dispositions: omitting it here silently dropped every later disposition.
          items,
          approval: row.approval,
          rmaNumber: row.rmaNumber,
          inspections: row.inspections,
          refundDecision: row.refundDecision,
          decision,
          receiptEvidence,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        throw new ConcurrencyError(
          `ReturnRequest ${returnId} was modified concurrently (expected version ${returnRequest.version})`,
        );
      }
    }

    const attempts = ReturnRequestMapper.toAttemptRows(returnRequest, tenantId);
    if (attempts.length > 0) {
      await client.returnAttempt.createMany({ data: attempts, skipDuplicates: true });
    }

    await this.deps.outbox.write(
      returnRequest.pullDomainEvents(),
      { ...this.deps.context, tenantId },
      client,
    );
  }

  /** ADR-0014: `tenantId` is an explicit parameter; reuse the caller's `tx` if given, else scope via `runReadScoped`. */
  async findById(id: string, tenantId: string, tx?: unknown): Promise<ReturnRequest | null> {
    // `id` is `@db.Uuid`: a non-UUID text would raise in the database instead of simply matching nothing.
    if (!UUID.test(id)) return null;
    return this.findOne({ id, tenantId }, tenantId, tx);
  }

  async findBySubmissionKey(
    key: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<ReturnRequest | null> {
    return this.findOne({ tenantId, submissionKey: key }, tenantId, tx);
  }

  async findByOrderRef(
    orderRef: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<ReturnRequest | null> {
    const found = this.strict(await this.readByOrder(orderRef, tenantId, tx, "newest"));
    return found[0] ?? null;
  }

  async listByOrder(
    orderRef: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly ReturnRequest[]> {
    return this.strict(await this.readByOrder(orderRef, tenantId, tx, "all"));
  }

  async listByOrderTolerant(
    orderRef: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<ReturnListing> {
    return this.readByOrder(orderRef, tenantId, tx, "all");
  }

  /** The strict reads never hand back a partial list: an unreadable row is an error, not an omission. */
  private strict(listing: ReturnListing): readonly ReturnRequest[] {
    const first = listing.unreadable[0];
    if (first !== undefined) {
      throw new UnexpectedError(`Corrupt return row ${first.returnId}: it cannot be read`);
    }
    return listing.returns;
  }

  /**
   * (1) The tenant's own rows whose trimmed, lowercased `order_ref` equals the trimmed, lowercased `orderRef` — the
   * `(tenant_id, order_ref)` index narrows to one tenant's small table, and the text is never cast to a uuid;
   * (2) a tenant-predicated `findMany` over exactly those ids, ordered by `createdAt` then id.
   */
  private async readByOrder(
    orderRef: string,
    tenantId: string,
    tx: unknown,
    mode: "all" | "newest",
  ): Promise<ReturnListing> {
    const refKey = orderRef.trim().toLowerCase();
    if (refKey === "") return { returns: [], unreadable: [] };
    const run = async (client: TransactionClient): Promise<ReturnListing> => {
      const ids =
        mode === "newest"
          ? await client.$queryRaw<{ id: string }[]>`
              SELECT "id" FROM "returns"."return_requests"
              WHERE "tenant_id" = ${tenantId} AND lower(btrim("order_ref")) = ${refKey}
              ORDER BY "created_at" DESC, "id" DESC
              LIMIT 1`
          : await client.$queryRaw<{ id: string }[]>`
              SELECT "id" FROM "returns"."return_requests"
              WHERE "tenant_id" = ${tenantId} AND lower(btrim("order_ref")) = ${refKey}`;
      if (ids.length === 0) return { returns: [], unreadable: [] };
      const rows = await client.returnRequest.findMany({
        where: { tenantId, id: { in: ids.map((r) => r.id) } },
        include: { attempts: { where: { tenantId }, orderBy: { occurredAt: "asc" } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      const returns: ReturnRequest[] = [];
      const unreadable: { returnId: string; orderRef: string }[] = [];
      for (const row of rows) {
        try {
          returns.push(this.toAggregate(row));
        } catch {
          // a corrupt row is named (id + order ref as stored), never guessed at and never dropped silently
          unreadable.push({ returnId: row.id, orderRef: row.orderRef });
        }
      }
      return { returns, unreadable };
    };
    return tx !== undefined && tx !== null
      ? run(tx as TransactionClient)
      : runReadScoped(this.deps.prisma, tenantId, run);
  }

  private async findOne(
    where: { readonly tenantId: string } & Record<string, string>,
    tenantId: string,
    tx: unknown,
  ): Promise<ReturnRequest | null> {
    const run = (client: TransactionClient) =>
      client.returnRequest.findFirst({
        where,
        // The nested attempts are tenant-scoped explicitly too; their order is restored by the aggregate on reload.
        include: { attempts: { where: { tenantId }, orderBy: { occurredAt: "asc" } } },
      });
    const row =
      tx !== undefined && tx !== null
        ? await run(tx as TransactionClient)
        : await runReadScoped(this.deps.prisma, tenantId, run);
    if (row === null) return null;
    return this.toAggregate(row);
  }

  private toAggregate(row: PersistedRow): ReturnRequest {
    return ReturnRequestMapper.toDomain(
      {
        ...row,
        // `items`/`inspections` are arrays of closed object shapes without index signatures, so they
        // don't structurally overlap with the Prisma `JsonValue` union (comparability fails).
        items: row.items as unknown as ReturnRequestRow["items"],
        approval: row.approval as ReturnRequestRow["approval"],
        inspections: row.inspections as unknown as ReturnRequestRow["inspections"],
        refundDecision: row.refundDecision as ReturnRequestRow["refundDecision"],
        decision: row.decision as ReturnRequestRow["decision"],
        receiptEvidence: row.receiptEvidence as ReturnRequestRow["receiptEvidence"],
      },
      row.attempts,
    );
  }

  private requireTx(tx: unknown): TransactionClient {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaReturnRequestRepository.save requires the unit of work's transaction client (ADR-0003).",
      );
    }
    return tx as TransactionClient;
  }
}

type ReturnRequestRow = Parameters<typeof ReturnRequestMapper.toDomain>[0];
type PersistedRow = Prisma.ReturnRequestGetPayload<{ include: { attempts: true } }>;

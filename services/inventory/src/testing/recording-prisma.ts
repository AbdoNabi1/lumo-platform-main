import type { Database } from "@platform/db";

/** One recorded call on the fake client, in call order. */
export type RecordedCall =
  | {
      readonly kind: "delegate";
      readonly delegate: string;
      readonly method: string;
      readonly args: unknown;
    }
  | { readonly kind: "raw"; readonly sql: string; readonly values: readonly unknown[] }
  | { readonly kind: "transaction"; readonly event: "begin" | "commit" | "rollback" };

export interface RecordingPrisma {
  /** Cast of the recorder to the production `Database` type — it implements only what the adapters call. */
  readonly prisma: Database;
  readonly calls: RecordedCall[];
  /** The options argument of every `$transaction(fn, options)` call, in order (`undefined` when none was passed). */
  readonly transactionOptions: unknown[];
  /** The delegate calls only (`inventoryAdjustment.createMany`, …), in order. */
  delegateCalls(): readonly {
    readonly delegate: string;
    readonly method: string;
    readonly args: unknown;
  }[];
}

/** Scripted result per `delegate.method`: a value, or a function of the call args. */
type Script = Readonly<Record<string, unknown>>;

const DELEGATE_METHODS: Readonly<Record<string, readonly string[]>> = {
  inventoryAdjustment: ["createMany", "findMany"],
  inventoryItem: ["findMany"],
};

/**
 * Test-only recording fake (contracts appendix §8.4): exposes only the delegates and raw/transaction entry points
 * the stock adapters call, records `{delegate, method, args}` in call order and returns scripted rows
 * (`"inventoryAdjustment.findMany": [...]`, a value or `(args) => value`). `$transaction(fn)` runs `fn` with the
 * same recorder and records begin/commit/rollback. It never emulates SQL.
 */
export function createRecordingPrisma(script: Script = {}): RecordingPrisma {
  const calls: RecordedCall[] = [];
  const transactionOptions: unknown[] = [];
  const client: Record<string, unknown> = {};

  for (const [delegate, methods] of Object.entries(DELEGATE_METHODS)) {
    const target: Record<string, unknown> = {};
    for (const method of methods) {
      target[method] = (args: unknown): Promise<unknown> => {
        calls.push({ kind: "delegate", delegate, method, args });
        const scripted = script[`${delegate}.${method}`];
        if (typeof scripted === "function") {
          return Promise.resolve((scripted as (a: unknown) => unknown)(args));
        }
        if (scripted !== undefined) return Promise.resolve(scripted);
        return Promise.resolve(method === "findMany" ? [] : { count: 0 });
      };
    }
    client[delegate] = target;
  }

  client["$executeRaw"] = (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<number> => {
    calls.push({ kind: "raw", sql: strings.join("?"), values });
    return Promise.resolve(0);
  };

  // Tagged-template `$queryRaw`: recorded like `$executeRaw`; scripted by the key `$queryRaw` (a value, or a function of
  // `{ sql, values }`), default `[]`.
  client["$queryRaw"] = (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown> => {
    const sql = strings.join("?");
    calls.push({ kind: "raw", sql, values });
    const scripted = script["$queryRaw"];
    if (typeof scripted === "function") {
      return Promise.resolve((scripted as (a: unknown) => unknown)({ sql, values }));
    }
    return Promise.resolve(scripted ?? []);
  };

  client["$transaction"] = async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
    transactionOptions.push(options);
    calls.push({ kind: "transaction", event: "begin" });
    try {
      const result = await fn(client);
      calls.push({ kind: "transaction", event: "commit" });
      return result;
    } catch (error) {
      calls.push({ kind: "transaction", event: "rollback" });
      throw error;
    }
  };

  return {
    prisma: client as unknown as Database,
    calls,
    transactionOptions,
    delegateCalls: () =>
      calls.flatMap((call) =>
        call.kind === "delegate"
          ? [{ delegate: call.delegate, method: call.method, args: call.args }]
          : [],
      ),
  };
}

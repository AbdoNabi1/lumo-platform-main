/** An order line as the order read names it. Client-safe. */
export interface LineName {
  readonly name: string;
  readonly variantTitle: string | null;
}

/** Product and variant, each isolated for its own direction. */
export function LineLabel({ line }: { readonly line: LineName }) {
  return (
    <>
      <bdi dir="auto">{line.name}</bdi>
      {line.variantTitle !== null && (
        <>
          {" · "}
          <bdi dir="auto">{line.variantTitle}</bdi>
        </>
      )}
    </>
  );
}

/** The same words as plain text, for an accessible name. */
export function lineText(line: LineName, quantity?: number): string {
  const variant = line.variantTitle === null ? "" : ` · ${line.variantTitle}`;
  return `${line.name}${variant}${quantity === undefined ? "" : ` × ${quantity}`}`;
}

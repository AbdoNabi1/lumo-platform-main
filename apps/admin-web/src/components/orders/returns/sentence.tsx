import { Fragment, type ReactNode } from "react";

/** A template with `{name}` slots filled by elements, so a name can be isolated for its own direction. */
export function sentence(template: string, values: Readonly<Record<string, ReactNode>>): ReactNode {
  return template.split(/(\{\w+\})/).map((part, index) => {
    const name = part.startsWith("{") ? part.slice(1, -1) : "";
    return <Fragment key={index}>{name in values ? values[name] : part}</Fragment>;
  });
}

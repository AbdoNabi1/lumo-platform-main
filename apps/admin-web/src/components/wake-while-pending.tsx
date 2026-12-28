"use client";

import { useEffect, useState } from "react";

// Next 15.5.28's bundled React can lose a suspended update's ping. Remove this when React is fixed.
export function WakeWhilePending({ pending }: { readonly pending: boolean }) {
  const [, wake] = useState(0);
  useEffect(() => {
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      wake((count) => count + 1);
      timer = setTimeout(tick, 500);
    };
    timer = setTimeout(tick, 300);
    return () => clearTimeout(timer);
  }, [pending]);
  return null;
}

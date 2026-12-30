"use client";

import { useEffect, useState } from "react";
import { randomToken } from "@/lib/products/handles";

/**
 * The id one create form keeps until its record exists, so that sending it again after a lost
 * answer is recognised as the same request (see `lib/new-handle.ts`). It travels in a hidden input
 * named `handleAttempt`. Empty until the page is hydrated: the action then makes one of its own.
 */
export function useHandleAttempt(state: { readonly status: string }): string {
  const [attempt, setAttempt] = useState("");
  useEffect(() => {
    if (state.status === "idle" || state.status === "success") setAttempt(randomToken(16));
  }, [state]);
  return attempt;
}

/**
 * Runs `refresh` only when this site answers. `router.refresh()` that cannot fetch turns into a full page load, so with
 * the connection down the browser's own error page would replace what the screen has to say. Client-side.
 */
export async function whenReachable(refresh: () => void): Promise<void> {
  try {
    const answer = await fetch("/api/healthz", { cache: "no-store" });
    if (answer.ok) refresh();
  } catch {
    // not reachable: the screen stays as it is
  }
}

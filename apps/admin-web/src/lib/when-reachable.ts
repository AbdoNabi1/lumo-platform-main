/**
 * Runs `refresh` only when this site answers with its own health body. `router.refresh()` that cannot fetch turns into a
 * full page load, so with the connection down the browser's own error page would replace what the screen has to say; a
 * login page, a redirect or any other answer on the way says as little about that fetch. Best effort: the fetch after it
 * can still fail. Client-side.
 */
export async function whenReachable(refresh: () => void): Promise<void> {
  try {
    const answer = await fetch("/api/healthz", { cache: "no-store", redirect: "error" });
    const body =
      answer.status === 200 ? ((await answer.json()) as { status?: unknown } | null) : null;
    if (body?.status === "ok" && Object.keys(body).length === 1) refresh();
  } catch {
    // not reachable, or not our answer: the screen stays as it is
  }
}

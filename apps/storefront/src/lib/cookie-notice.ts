import { cache } from "react";
import { cookies } from "next/headers";
import { unstable_cache } from "next/cache";
import { NOTICE_COOKIE } from "./cookie-notice-model";
import { currentShopId, fetchPublicTrackingSettings } from "./runtime-api";
import { STOREFRONT_CACHE_TTL_SECONDS } from "./shell-tag";

/** The cache tag of one shop's tracking settings (the cookie notice switch). */
export const trackingSettingsTag = (shopId: string): string => `tracking-settings:${shopId}`;

/**
 * Whether the shop wants the cookie notice (Tracking P2-D12). Display only, so it rides the same 60 s
 * per-shop cache as the shell and keeps a settings read off every page view. A failed read throws inside
 * the cached function (so a failure is never cached) and the notice is HIDDEN: the owner's rule is that
 * a failed read never gets in the way of shopping, and the notice gates nothing, so hiding it is safe.
 */
export const getCookieNoticeEnabled = cache(async (): Promise<boolean> => {
  try {
    const shopId = await currentShopId();
    const settings = await unstable_cache(
      async () => {
        const read = await fetchPublicTrackingSettings(shopId);
        if (read === null) throw new Error("storefront tracking settings read failed");
        return read;
      },
      ["tracking-settings", shopId, "notice"],
      { tags: [trackingSettingsTag(shopId)], revalidate: STOREFRONT_CACHE_TTL_SECONDS },
    )();
    return settings.cookieNoticeEnabled;
  } catch {
    console.error("storefront: tracking settings unavailable, the cookie notice stays hidden");
    return false;
  }
});

/** The notice shows when the shop has it on and this browser has not pressed OK (no `_mb_notice=1`). */
export async function shouldShowCookieNotice(): Promise<boolean> {
  if ((await cookies()).get(NOTICE_COOKIE)?.value === "1") return false;
  return getCookieNoticeEnabled();
}

import { cache } from "react";
import { unstable_cache } from "next/cache";
import { currentShopId, fetchPublicStore, type PublicStore } from "./runtime-api";
import { shellTag, STOREFRONT_CACHE_TTL_SECONDS } from "./shell-tag";

/** What kind of site a shop is: fixed at sign-up, so a cached answer never goes stale in a way that matters. */
export type SiteType = PublicStore["siteType"];

/**
 * The shop's site type for this request, for the homepage. It rides the same 60 s per-shop cache as the
 * shell (key parts and tag carry the shop id, so one shop's answer is never another's; the shell's
 * revalidation tag refreshes it too), which keeps `/public/store` off nearly every page view. A cold read
 * is bounded (`fetchPublicStore` gives up after 1.5 s) and a failed read throws inside the cached function
 * so it is never stored; the page then treats the shop as a store, as it does for an older runtime. Cart
 * and checkout keep their own fresh `getPublicStore` read.
 */
export const getRequestSiteType = cache(async (): Promise<SiteType> => {
  try {
    const shopId = await currentShopId();
    return await unstable_cache(
      async () => {
        const read = await fetchPublicStore(shopId);
        if (read === null) throw new Error("storefront public store read failed");
        return read.siteType;
      },
      ["public-store", shopId, "site-type"],
      { tags: [shellTag(shopId)], revalidate: STOREFRONT_CACHE_TTL_SECONDS },
    )();
  } catch {
    return "store";
  }
});

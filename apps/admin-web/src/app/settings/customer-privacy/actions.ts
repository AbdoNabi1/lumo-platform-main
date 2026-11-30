"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { saveTrackingSettings } from "@/lib/api/tracking-settings";
import { newIdempotencyKey } from "@/lib/api/mutation";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import {
  isConsentPolicy,
  readExpectedVersion,
  type TrackingSettingsFormState,
} from "@/lib/tracking-settings-model";

const CUSTOMER_PRIVACY_PATH = "/settings/customer-privacy";

/**
 * Settings > Customer privacy: saves the cookie notice switch. The consent policy goes back exactly as
 * the page loaded it (the page only shows it; there is nothing to choose yet). `expectedVersion` is the
 * version the page holds; a stale one is a 409 and never an overwrite. Every call that reached the API
 * refreshes the page, ok or not, so what it shows is what the API holds.
 */
export async function saveCustomerPrivacyAction(
  _previous: TrackingSettingsFormState,
  formData: FormData,
): Promise<TrackingSettingsFormState> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const dictionary = dictionaryFor(isLocale(stored) ? stored : DEFAULT_LOCALE);

  const expectedVersion = readExpectedVersion(formData.get("expectedVersion"));
  const consentPolicy = formData.get("consentPolicy");
  if (expectedVersion === undefined || !isConsentPolicy(consentPolicy)) {
    return { status: "error", message: dictionary.formErrors.invalid };
  }

  const result = await saveTrackingSettings(
    {
      consentPolicy,
      cookieNoticeEnabled: formData.get("cookieNoticeEnabled") === "on",
      expectedVersion,
    },
    newIdempotencyKey(),
  );
  revalidatePath(CUSTOMER_PRIVACY_PATH);

  switch (result.outcome) {
    case "ok":
      return { status: "success", settings: result.data };
    case "conflict":
      return {
        status: "error",
        message: dictionary.customerPrivacySettings.conflict,
        conflict: true,
      };
    case "unauthorized":
      return { status: "error", message: dictionary.formErrors.unauthorized };
    case "forbidden":
      return { status: "error", message: dictionary.formErrors.forbidden };
    case "not_found":
      return { status: "error", message: dictionary.formErrors.notFound };
    case "invalid":
      return { status: "error", message: dictionary.formErrors.invalid };
    case "error":
      return { status: "error", message: dictionary.formErrors.unexpected };
  }
}

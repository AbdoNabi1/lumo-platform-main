/** English (LTR) copy for the Morbeh platform admin. This module also defines the shape every other locale must satisfy. */
export const en = {
  brand: "Morbeh",
  shell: {
    title: "Morbeh Platform",
    roleAdmin: "Platform admin",
  },
  nav: {
    primary: "Main",
    openMenu: "Open menu",
    overview: "Overview",
    merchants: "Merchants",
  },
  topbar: {
    account: "Account",
    signOut: "Sign out",
    language: "Language",
  },
  states: {
    loadFailed: "Couldn't load",
    tryAgain: "Try again",
    unauthorized: "You don't have access to these figures.",
    modeOff: {
      title: "The platform is not in multi-store mode",
      body: "This dashboard only works when the platform runs in multi-store mode. The runtime is currently in single-store mode, so there is nothing to show here.",
    },
    unavailable: {
      label: "Not available",
      readFailed: "Couldn't be read right now",
      notConfigured: "Not set up yet",
      unknown: "Unknown",
    },
  },
  pagination: {
    previous: "Previous",
    next: "Next",
  },
  notFound: {
    title: "Page not found",
    body: "There is no page at this address. Check the link, or go back to the overview.",
    backToOverview: "Back to the overview",
  },
  forbidden: {
    title: "Access denied",
    body: "Your account doesn't have permission to use the platform admin. If you believe this is a mistake, ask a platform administrator to review your role.",
    signOut: "Sign out",
  },
  errorPage: {
    title: "Something went wrong",
    body: "An unexpected error occurred. Try again, or go back to the overview.",
    retry: "Try again",
    backToOverview: "Back to the overview",
  },
} as const;

/** Widens the literal types `as const` produces, so other locales can supply their own strings. */
type Widen<T> = T extends string ? string : { readonly [K in keyof T]: Widen<T[K]> };

export type Dictionary = Widen<typeof en>;

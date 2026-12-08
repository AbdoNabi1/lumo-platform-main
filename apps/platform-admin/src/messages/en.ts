/** English (LTR) copy for the Morbeh platform admin. This module also defines the shape every other locale must satisfy. */
export const en = {
  login: {
    brand: "Morbeh Platform",
    subtitle: "Sign in with your Morbeh team account.",
    email: "Email",
    password: "Password",
    submit: "Sign in",
    errors: {
      invalid: "Email or password is incorrect.",
      unavailable: "Sign-in is temporarily unavailable.",
      limited: "Too many attempts. Wait a few minutes and try again.",
      mfa: "Two-step verification is required for this account, but it can't be completed here. Ask a Morbeh administrator.",
      expired: "Your sign-in expired. Start again.",
      notPlatform: "This account is not allowed to use the Morbeh platform dashboard.",
    },
    verify: {
      subtitle: "Enter the code from your authenticator app.",
      backupSubtitle: "Enter one of your backup codes.",
      codeLabel: "Authentication code",
      backupLabel: "Backup code",
      hint: "The 6-digit number from your app — not the setup key",
      keyWarning: "This looks like the setup key. Enter the 6-digit number your app shows.",
      submit: "Verify",
      useBackup: "Use a backup code",
      useApp: "Use the authenticator app instead",
      back: "Back to sign in",
      errors: {
        code: "That code didn't work. Try again.",
        limited: "Too many attempts. Wait a few minutes and try again.",
        unavailable: "Sign-in is temporarily unavailable.",
      },
    },
    setup: {
      intro: "Two-step verification is required for your account. Set it up now.",
      loading: "Preparing your setup…",
      step1:
        "Add this key to an authenticator app such as Google Authenticator, 1Password or Authy.",
      step2: "Then enter the 6-digit code the app shows.",
      codeLabel: "Authentication code",
      hint: "The 6-digit number from your app — not the setup key",
      keyWarning: "This looks like the setup key. Enter the 6-digit number your app shows.",
      confirm: "Confirm",
      confirming: "Checking…",
      retry: "Try again",
      back: "Back to sign in",
      codesTitle: "Save your backup codes",
      codesBody:
        "Each code works once if you can't use your authenticator app. They won't be shown again.",
      leaving: "Taking you to the dashboard…",
      errors: {
        wrongCode: "That code didn't work. Enter the 6-digit number your app shows now.",
        limited: "Too many attempts. Wait a few minutes and try again.",
        unavailable: "Sign-in is temporarily unavailable.",
      },
      keyLabels: {
        keyLabel: "Setup key",
        copy: "Copy key",
        copied: "Copied",
        openInApp: "Open in authenticator app",
      },
      codeLabels: {
        listLabel: "Backup codes",
        copyAll: "Copy all",
        copied: "Copied",
        download: "Download .txt",
        fileHeading: "Morbeh platform backup codes",
        savedLabel: "I saved my backup codes",
        done: "Continue to the dashboard",
      },
    },
  },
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
  overview: {
    description: "Merchants on the platform by status, and the newest ones.",
    statsLabel: "Merchants by status",
    total: "Total merchants",
    active: "Active",
    suspended: "Suspended",
    cancelled: "Cancelled",
    newestTitle: "Newest merchants",
    newestEmpty: "No merchants yet.",
    viewAll: "View all merchants",
  },
  merchants: {
    description: "Every merchant on the platform. Search by name, slug or account holder email.",
    total: "Merchants: {count}",
    status: {
      active: "Active",
      suspended: "Suspended",
      cancelled: "Cancelled",
    },
    toolbar: {
      searchLabel: "Search merchants",
      searchPlaceholder: "Name, slug or account holder email",
      statusLabel: "Status",
      allStatuses: "All statuses",
      submit: "Search",
      clear: "Clear filters",
    },
    table: {
      label: "Merchants",
      name: "Name",
      slug: "Slug",
      owner: "Account holder (earliest staff account)",
      status: "Status",
      created: "Created",
      noOwner: "No staff account on record",
      emptyPage: "There are no more merchants on this page.",
    },
    empty: {
      none: "No merchants yet",
      noMatch: "No merchants match this search",
    },
    badRequest: "This page address is not valid.",
    firstPage: "Back to the first page",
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

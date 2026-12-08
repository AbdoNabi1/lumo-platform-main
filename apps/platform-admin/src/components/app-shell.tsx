import type { ReactElement, ReactNode } from "react";
import { Avatar, AvatarFallback, ThemeToggle, cn } from "@platform/ui";
import { AccountMenu } from "./account-menu";
import { BrandMark } from "./brand-mark";
import { LocaleSwitch } from "./locale-switch";
import { MobileNav } from "./mobile-nav";
import { SidebarNav } from "./sidebar-nav";
import { SignOutLink } from "./sign-out-link";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";

export interface CurrentUser {
  readonly name: string;
  readonly role: string;
  readonly initials: string;
}

interface AppShellProps {
  readonly children: ReactNode;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly activeNavId: string;
  readonly user: CurrentUser;
}

/**
 * The platform admin chrome: sidebar, topbar and content region, laid out like admin-web's — a grey
 * sidebar whose current page is a white row, and no footer.
 *
 * Responsive contract
 *   ≥1024px  full sidebar with labels
 *   768px    sidebar collapses to an icon rail, labels move to `sr-only`
 *   <768px   sidebar leaves the layout entirely; the same nav opens as a drawer
 *
 * The layout is expressed with logical properties (`border-e`, `ms-*`, `text-start`), so
 * RTL is a direction change on `<html dir>` rather than a second stylesheet.
 *
 * A synchronous server component: it reads nothing itself; the page passes the dictionary, locale
 * and signed-in user.
 */
export function AppShell({ children, t, locale, activeNavId, user }: AppShellProps): ReactElement {
  return (
    <div className="lumo-canvas flex min-h-dvh">
      {/* Sidebar — hidden below md, icon rail at md, full at lg */}
      <aside
        className={cn(
          "border-border/50 bg-surface sticky top-0 hidden h-dvh shrink-0 flex-col gap-5 border-e py-4",
          "md:flex md:w-[76px] lg:w-[240px]",
        )}
      >
        <div className="flex items-center gap-2.5 px-5 max-lg:justify-center max-lg:px-2">
          <BrandMark />
          <span className="font-display truncate text-xl font-semibold tracking-tight max-lg:sr-only">
            {t.shell.title}
          </span>
        </div>

        {/* Who is signed in, and signing out, live in the topbar's account menu. */}
        <SidebarNav t={t} activeId={activeNavId} collapsible />
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="border-border/50 bg-card/80 sticky top-0 z-30 flex h-16 shrink-0 items-center gap-2 border-b px-4 backdrop-blur-sm sm:px-6">
          <MobileNav
            openLabel={t.nav.openMenu}
            title={t.shell.title}
            description={t.nav.primary}
            footer={
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar>
                      <AvatarFallback>{user.initials}</AvatarFallback>
                    </Avatar>
                    <div className="min-w-0">
                      <p className="truncate font-medium" dir="auto">
                        {user.name}
                      </p>
                      <p className="text-muted-foreground truncate text-xs">{user.role}</p>
                    </div>
                  </div>
                  <ThemeToggle />
                </div>
                <SignOutLink label={t.topbar.signOut} />
              </div>
            }
          >
            <SidebarNav t={t} activeId={activeNavId} />
          </MobileNav>

          <div className="flex items-center gap-2 md:hidden">
            <BrandMark className="size-5" />
            <span className="font-display truncate font-semibold">{t.shell.title}</span>
          </div>

          <div className="ms-auto flex items-center gap-1 sm:gap-2">
            <LocaleSwitch locale={locale} label={t.topbar.language} />

            {/* The only theme control at sm+; below that it sits in the drawer's footer. */}
            <ThemeToggle className="hidden sm:inline-flex" />

            <AccountMenu t={t} user={user} />
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">{children}</main>
      </div>
    </div>
  );
}

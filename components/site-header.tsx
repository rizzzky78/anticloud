"use client";

import { useState } from "react";
import { SearchIcon, Briefcase, Command } from "lucide-react";
import { useJobs } from "@/components/jobs-context";
import { JobsDrawer } from "@/components/jobs-drawer";
import { Button } from "@/components/ui/button";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { SearchCommand } from "@/components/search-command";
import { NotificationsPopover } from "@/components/notifications-popover";
import { useClientValue } from "@/hooks/use-client-value";

/** `guest`: public pages without a session; search, notifications and tasks need sign-in. */
export function SiteHeader({ guest = false }: { guest?: boolean }) {
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const { setDrawerOpen, jobs } = useJobs();
  const isMac = useClientValue(() => /Mac|iPhone|iPad/.test(navigator.userAgent), false);
  const runningCount = jobs.filter(
    (j) => j.status === "PENDING" || j.status === "RUNNING",
  ).length;

  return (
    <header className="sticky top-0 z-30 flex shrink-0 items-center gap-2 border-b border-border/60 bg-sidebar/90 px-2 pt-[env(safe-area-inset-top)] backdrop-blur supports-backdrop-filter:bg-sidebar/75 sm:gap-4 sm:px-4 md:border-transparent lg:px-6">
      <div className="flex h-14 w-full items-center gap-1 sm:h-15 sm:gap-4">
        <SidebarTrigger className="size-11 shrink-0 md:-ml-1 md:size-9" />

        <div className="flex min-w-0 flex-1 justify-center">
          <Button
            variant="outline"
            aria-label={guest ? "Sign in to search" : "Search files"}
            aria-keyshortcuts={guest ? undefined : "Meta+K Control+K"}
            disabled={guest}
            className="h-11 w-full max-w-2xl min-w-0 cursor-pointer justify-between rounded-full border border-transparent bg-muted/60 pr-2 pl-4 font-normal tracking-normal text-muted-foreground normal-case shadow-none hover:bg-muted md:h-10"
            onClick={() => setIsSearchOpen(true)}
          >
            <span className="flex min-w-0 items-center gap-2">
              <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate text-sm">
                <span className="sm:hidden">{guest ? "Sign in to search" : "Search"}</span>
                <span className="hidden sm:inline">
                  {guest ? "Sign in to search Anticloud" : "Search in Anticloud"}
                </span>
              </span>
            </span>
            <kbd className="hidden h-6 items-center gap-0.5 rounded-full border bg-background px-2 font-mono text-xs font-medium text-muted-foreground select-none sm:inline-flex">
              {isMac ? <Command className="size-3" /> : "Ctrl "}K
            </kbd>
          </Button>
        </div>

        {!guest && (
        <>
        <SearchCommand open={isSearchOpen} onOpenChange={setIsSearchOpen} />

        <div className="flex shrink-0 items-center gap-0.5 sm:gap-2">
          <NotificationsPopover />

          <Button
            variant="ghost"
            size="icon"
            className="relative size-11 cursor-pointer rounded-full text-muted-foreground hover:bg-muted/80 hover:text-foreground md:size-9"
            onClick={() => setDrawerOpen(true)}
            aria-label={
              runningCount > 0
                ? `Tasks console, ${runningCount} running`
                : "Tasks console"
            }
            title="Tasks console"
          >
            <Briefcase className="size-[17px]" />
            {runningCount > 0 && (
              <span className="absolute top-2.5 right-2.5 size-2 animate-pulse rounded-full border border-background bg-primary md:top-1.5 md:right-1.5" />
            )}
          </Button>

          <JobsDrawer />
        </div>
        </>
        )}
      </div>
    </header>
  );
}

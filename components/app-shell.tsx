import { cookies } from "next/headers";
import { env } from "@/lib/env";
import { AppSidebar } from "@/components/app-sidebar";
import { SiteHeader } from "@/components/site-header";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { JobsProvider } from "@/components/jobs-context";
import { UploadTray } from "@/components/upload-tray";

interface ShellUser {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  role?: string | null;
}

/**
 * The app frame (sidebar, header, content column, upload tray). Shared by the
 * signed-in app and the public pages; `user: null` renders the same layout in
 * guest mode, with everything that needs an account disabled or hidden.
 */
export async function AppShell({
  user,
  children,
}: {
  user: ShellUser | null;
  children: React.ReactNode;
}) {
  // Desktop collapse state, written by SidebarProvider; read here so the first
  // render already matches it (no expand-then-collapse flash).
  const sidebarOpen = (await cookies()).get("sidebar_state")?.value !== "false";

  return (
    <SidebarProvider
      defaultOpen={sidebarOpen}
      style={
        {
          "--sidebar-width": "calc(var(--spacing) * 72)",
          "--header-height": "calc(var(--spacing) * 12)",
        } as React.CSSProperties
      }
    >
      <JobsProvider>
        <AppSidebar user={user} allowSignUp={env.ALLOW_SIGNUP} />
        <SidebarInset className="bg-sidebar flex min-h-dvh min-w-0 flex-col">
          <SiteHeader guest={!user} />
          <div
            className="@container/main mx-auto flex w-full max-w-7xl min-w-0 flex-1 flex-col px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-6 sm:pb-[max(1.5rem,env(safe-area-inset-bottom))]"
          >
            {children}
          </div>
        </SidebarInset>
        {user && <UploadTray userId={user.id} />}
      </JobsProvider>
    </SidebarProvider>
  );
}

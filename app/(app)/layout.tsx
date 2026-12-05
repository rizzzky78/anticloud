import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { AppSidebar } from "@/components/app-sidebar";
import { SiteHeader } from "@/components/site-header";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { JobsProvider } from "@/components/jobs-context";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");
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
        <AppSidebar user={session.user} />
        <SidebarInset className="bg-[#f8f9fa] dark:bg-zinc-900 flex min-h-dvh min-w-0 flex-col">
          <SiteHeader />
          <div
            className="@container/main mx-auto flex w-full max-w-7xl min-w-0 flex-1 flex-col px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-6 sm:pb-[max(1.5rem,env(safe-area-inset-bottom))]"
          >
            {children}
          </div>
        </SidebarInset>
      </JobsProvider>
    </SidebarProvider>
  );
}

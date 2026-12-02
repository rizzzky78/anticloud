import type { Metadata } from "next";
import Link from "next/link";
import { CloudIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getCurrentUser } from "@/lib/auth-context";

export const metadata: Metadata = {
  title: "Public files · Anticloud",
  robots: { index: false, follow: false },
};

/** Shell for anonymous (guest) browsing of PUBLIC files. */
export default async function PublicLayout({ children }: { children: React.ReactNode }) {
  const session = await getCurrentUser().catch(() => null);

  return (
    <div className="flex min-h-dvh flex-col bg-muted/30">
      <header className="sticky top-0 z-30 flex h-[calc(3.5rem+env(safe-area-inset-top))] items-center justify-between gap-3 border-b bg-background px-4 pt-[env(safe-area-inset-top)] sm:px-6">
        <Link href="/public" className="flex min-h-10 min-w-0 items-center gap-2 text-sm font-semibold">
          <CloudIcon className="size-4" /> Anticloud
          <span className="hidden font-normal text-muted-foreground sm:inline">· Public files</span>
        </Link>
        <Button asChild size="sm" variant={session ? "outline" : "default"} className="shrink-0 max-sm:h-10">
          <Link href={session ? "/files" : "/sign-in"}>{session ? "Open app" : "Sign in"}</Link>
        </Button>
      </header>
      <main className="flex min-w-0 flex-1 flex-col px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-6 sm:pt-6 sm:pb-[max(1.5rem,env(safe-area-inset-bottom))]">
        {children}
      </main>
    </div>
  );
}

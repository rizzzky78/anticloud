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
    <div className="flex min-h-screen flex-col bg-muted/30">
      <header className="flex h-14 items-center justify-between border-b bg-background px-4 sm:px-6">
        <Link href="/public" className="flex items-center gap-2 text-sm font-semibold">
          <CloudIcon className="size-4" /> Anticloud
          <span className="font-normal text-muted-foreground">· Public files</span>
        </Link>
        <Button asChild size="sm" variant={session ? "outline" : "default"}>
          <Link href={session ? "/files" : "/sign-in"}>{session ? "Open app" : "Sign in"}</Link>
        </Button>
      </header>
      <main className="flex flex-1 flex-col p-4 sm:p-6">{children}</main>
    </div>
  );
}

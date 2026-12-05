import type { Metadata } from "next";
import { getCurrentUser } from "@/lib/auth-context";
import { AppShell } from "@/components/app-shell";

export const metadata: Metadata = {
  title: "Public files · Anticloud",
  robots: { index: false, follow: false },
};

/**
 * Public (guest) browsing of PUBLIC files, in the same frame as the app.
 * Signed-in visitors get their full sidebar; guests get the same layout with
 * account-only features disabled or hidden.
 */
export default async function PublicLayout({ children }: { children: React.ReactNode }) {
  const session = await getCurrentUser().catch(() => null);

  return <AppShell user={session?.user ?? null}>{children}</AppShell>;
}

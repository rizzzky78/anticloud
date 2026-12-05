import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { AppShell } from "@/components/app-shell";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  return <AppShell user={session.user}>{children}</AppShell>;
}

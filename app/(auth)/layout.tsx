import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { HeartIcon } from "lucide-react";
import { AuthBackgroundCarousel } from "./auth-background-carousel";

export default async function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getCurrentUser();
  if (session) redirect("/files");

  return (
    <div className="dark relative flex min-h-dvh flex-col items-center justify-center px-4 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] text-foreground sm:py-10">
      <AuthBackgroundCarousel />

      {children}

      <footer className="mt-6 flex items-center gap-1.5 text-xs text-white/60 sm:mt-8">
        <span>made with</span>
        <HeartIcon className="size-3.5 fill-rose-500 text-rose-500" />
        <span>by</span>
        <a
          href="https://codebyrzky.site"
          target="_blank"
          rel="noopener noreferrer"
          className="-my-2 py-2 font-medium text-white/80 underline-offset-4 transition-colors hover:text-white hover:underline"
        >
          codebyrzky
        </a>
      </footer>
    </div>
  );
}

import { NotFoundState } from "@/components/not-found-state";

export default function NotFound() {
  return (
    <main className="flex min-h-dvh flex-1 items-center justify-center px-4 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <NotFoundState />
    </main>
  );
}

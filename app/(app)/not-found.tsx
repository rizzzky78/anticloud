import { NotFoundState } from "@/components/not-found-state";

// Rendered inside the app shell when a page calls notFound().
export default function AppNotFound() {
  return <NotFoundState className="min-h-[50dvh] flex-1" />;
}

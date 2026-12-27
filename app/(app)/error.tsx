"use client"; // Error boundaries must be Client Components

import { ErrorFallback } from "@/components/error-fallback";

// Keeps the sidebar and header usable when a single page fails.
export default function AppError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <ErrorFallback
      error={error}
      onRetry={retry}
      className="min-h-[50dvh] flex-1"
    />
  );
}

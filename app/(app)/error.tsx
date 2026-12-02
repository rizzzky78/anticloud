"use client"; // Error boundaries must be Client Components

import { ErrorFallback } from "@/components/error-fallback";

// Keeps the sidebar and header usable when a single page fails.
export default function AppError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  return (
    <ErrorFallback
      error={error}
      onRetry={unstable_retry}
      className="min-h-[50dvh] flex-1"
    />
  );
}

"use client"; // Error boundaries must be Client Components

import { ErrorFallback } from "@/components/error-fallback";

export default function Error({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return <ErrorFallback error={error} onRetry={retry} />;
}

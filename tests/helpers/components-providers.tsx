import type { ReactElement } from "react";
import { JobsProvider } from "@/components/jobs-context";
import { setup } from "./components-render";

/**
 * Render inside the real JobsProvider. The test file must mock
 * `@/lib/auth-client` (useSession) and `@/actions/jobs` (getJob), the
 * provider's network boundary.
 */
export function setupWithJobs(ui: ReactElement) {
  return setup(<JobsProvider>{ui}</JobsProvider>);
}

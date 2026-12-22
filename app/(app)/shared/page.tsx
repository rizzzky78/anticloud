import { redirect } from "next/navigation";
import { Share2Icon } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { present } from "@/lib/api/types";
import { SharedClient } from "./shared-client";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function SharedPage() {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  const [withMe, byMe, folders] = await Promise.all([
    call(api.GET("/api/v1/shares/with-me")).then((rows) => rows.map(present)),
    call(api.GET("/api/v1/shares/by-me")),
    call(api.GET("/api/v1/shares/folders-with-me")).then((rows) => rows.map(present)),
  ]);

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<Share2Icon />}
        title="Shared"
        description="Files colleagues shared with you, and files you are sharing with others."
      />

      <SharedClient withMe={withMe} byMe={byMe} folders={folders} />
    </div>
  );
}

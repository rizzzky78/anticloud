import type { Metadata } from "next";
import { EraserIcon } from "lucide-react";
import { BackgroundClient } from "@/components/image-tools/background-client";
import { PageHeader } from "@/components/page-header";

export const metadata: Metadata = { title: "Remove background" };

export default function RemoveBackgroundPage() {
  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<EraserIcon />}
        title="Remove background"
        description="Cut people, animals and products out of their background at full resolution. Everything happens in your browser: nothing is uploaded or stored."
      />
      <BackgroundClient />
    </div>
  );
}

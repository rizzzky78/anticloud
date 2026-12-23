import type { Metadata } from "next";
import { ImageDownIcon } from "lucide-react";
import { CompressClient } from "@/components/image-tools/compress-client";
import { PageHeader } from "@/components/page-header";

export const metadata: Metadata = { title: "Compress images" };

export default function CompressPage() {
  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<ImageDownIcon />}
        title="Compress images"
        description="Compress, convert and resize many images at once. Everything happens in your browser: nothing is uploaded or stored."
      />
      <CompressClient />
    </div>
  );
}

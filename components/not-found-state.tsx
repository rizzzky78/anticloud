import Link from "next/link";
import { FileQuestion } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { cn } from "@/lib/utils";

/** 404 body shared by the root and in-app not-found boundaries. */
export function NotFoundState({ className }: { className?: string }) {
  return (
    <Empty className={cn("border-0", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FileQuestion />
        </EmptyMedia>
        <EmptyTitle className="text-xl">Page not found</EmptyTitle>
        <EmptyDescription>
          The file or page you are looking for does not exist, was moved, or
          you no longer have access to it.
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button asChild>
          <Link href="/files">Go to your files</Link>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

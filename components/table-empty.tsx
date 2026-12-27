import { cn } from "@/lib/utils";

/**
 * The message below a table without rows. It stands outside the table, because a cell that spans
 * more columns than the header shows at this width would shift the column headings.
 */
export function TableEmpty({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex min-h-32 flex-col items-center justify-center gap-1 px-4 py-6 text-center text-sm text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}
